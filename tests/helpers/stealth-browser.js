/**
 * Browser test harness (contract C12): one stealth-wrapped headless browser **plus a network
 * tripwire**, so a test can never reach the internet by accident.
 *
 * The mission's hard rule is "do NOT hit facebook.com during automated tests". A tripwire that only
 * blocks the hostname we remembered is not enough — a module could fetch an IP, a CDN, a telemetry
 * endpoint. So every request the context makes is inspected: anything whose scheme is a network
 * scheme and whose host is not loopback is **aborted and recorded**, and the test can assert on the
 * recording. Fixtures run on `127.0.0.1`/`localhost` only.
 *
 * Usage:
 *     await withStealthBrowser({ seed: 'test-seed', gpuProfile: 'intel' }, async ({ page, tripwire }) => {
 *       await page.goto('about:blank');
 *       assert.equal(await page.evaluate(() => navigator.webdriver), false);
 *       assert.deepEqual(tripwire.blockedUrls, []);
 *     });
 */
import { chromium } from 'playwright';

import { applyStealth, buildStealthContext, buildStealthScript, stealthScriptHash } from '../../src/stealth/manager.js';
import { buildLaunchOptions, splitLaunchOptions } from '../../src/stealth/launch.js';

/** Hosts treated as loopback. `0.0.0.0` is accepted because Node binds it to mean "all local". */
export const LOOPBACK_HOSTS = Object.freeze(['127.0.0.1', 'localhost', '::1', '0.0.0.0']);

/** Schemes that never leave the machine. */
const LOCAL_SCHEMES = Object.freeze(['data:', 'blob:', 'about:', 'file:', 'chrome:', 'chrome-extension:', 'devtools:']);

/** Schemes that do leave the machine (and therefore must be loopback to be allowed). */
const NETWORK_SCHEMES = Object.freeze(['http:', 'https:', 'ws:', 'wss:', 'ftp:']);

/**
 * True when a URL stays on this machine.
 * @param {string} input
 * @returns {boolean}
 */
export function isLoopbackUrl(input) {
  let url;
  try {
    url = input instanceof URL ? input : new URL(String(input));
  } catch {
    return false;
  }
  if (LOCAL_SCHEMES.includes(url.protocol)) return true;
  if (!NETWORK_SCHEMES.includes(url.protocol)) return false;
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (LOOPBACK_HOSTS.includes(host)) return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (host.endsWith('.localhost')) return true;
  if (host === '::ffff:127.0.0.1') return true;
  return false;
}

/**
 * Create a tripwire. `install()` must run before any page is created.
 *
 * @param {{ allow?: string[] }} [options] extra hostnames to allow (a fixture on a non-loopback name)
 * @returns {{ blocked: object[], seen: string[], blockedUrls: string[], allowedHosts: string[],
 *   reset: () => void, install: (context: object) => Promise<void> }}
 */
export function createTripwire({ allow = [] } = {}) {
  const blocked = [];
  const seen = [];
  const allowedHosts = allow.map((host) => String(host).toLowerCase());

  function isAllowed(rawUrl) {
    if (isLoopbackUrl(rawUrl)) return true;
    try {
      const url = new URL(rawUrl);
      return allowedHosts.includes(url.hostname.toLowerCase());
    } catch {
      return false;
    }
  }

  const tripwire = {
    blocked,
    seen,
    allowedHosts,
    get blockedUrls() {
      return blocked.map((entry) => entry.url);
    },
    reset() {
      blocked.length = 0;
      seen.length = 0;
    },
    async install(context) {
      if (!context || typeof context.route !== 'function') {
        throw new TypeError('createTripwire().install(context): a Playwright BrowserContext is required');
      }
      await context.route('**/*', async (route) => {
        const request = route.request();
        const url = request.url();
        seen.push(url);
        if (isAllowed(url)) {
          await route.continue();
          return;
        }
        blocked.push({
          url,
          method: request.method(),
          resourceType: request.resourceType(),
          requestedAt: new Date().toISOString(),
        });
        await route.abort('blockedbyclient');
      });
    },
  };
  return tripwire;
}

function normalizeOptions(options) {
  const settings = options && typeof options === 'object' ? options : {};
  const seed = settings.seed === undefined ? `test-seed-${process.pid}` : settings.seed;
  const fingerprint = {
    gpuProfile: settings.gpuProfile ?? 'nvidia',
    seed,
    ...(settings.fingerprint && typeof settings.fingerprint === 'object' ? settings.fingerprint : {}),
  };
  if (settings.locale) fingerprint.locale = settings.locale;
  if (settings.languages) fingerprint.languages = settings.languages;
  if (settings.timezone) fingerprint.timezone = settings.timezone;
  if (settings.userAgent ?? settings.ua) fingerprint.userAgent = settings.userAgent ?? settings.ua;
  if (settings.platform) fingerprint.platform = settings.platform;
  if (settings.screen) fingerprint.screen = settings.screen;
  if (typeof settings.hardwareConcurrency === 'number') fingerprint.hardwareConcurrency = settings.hardwareConcurrency;
  if (typeof settings.deviceMemory === 'number') fingerprint.deviceMemory = settings.deviceMemory;
  if (settings.canvasNoise === false) fingerprint.canvasNoise = false;
  if (settings.audioNoise === false) fingerprint.audioNoise = false;
  if (settings.webglMask === false) fingerprint.webglMask = false;
  if (settings.webrtcShield === false) fingerprint.webrtcShield = false;
  if (settings.baseHardening === false) fingerprint.baseHardening = false;

  return {
    headless: settings.headless !== false,
    stealth: settings.stealth !== false,
    seed,
    gpuProfile: fingerprint.gpuProfile,
    modules: Array.isArray(settings.modules) ? settings.modules : null,
    allowedPublicIps: Array.isArray(settings.allowedPublicIps) ? settings.allowedPublicIps : [],
    profile: settings.profile ?? 'test',
    fingerprint,
    allow: Array.isArray(settings.allow) ? settings.allow : [],
    stealthOptions: settings.stealthOptions && typeof settings.stealthOptions === 'object' ? settings.stealthOptions : undefined,
    launchOptions: settings.launchOptions && typeof settings.launchOptions === 'object' ? settings.launchOptions : undefined,
    contextOptions: settings.contextOptions && typeof settings.contextOptions === 'object' ? settings.contextOptions : undefined,
  };
}

/**
 * Run `fn` against a fresh stealth browser whose every off-machine request is blocked.
 *
 * @template T
 * @param {{ seed?: string|number, gpuProfile?: 'nvidia'|'intel'|'apple', locale?: string,
 *   ua?: string, userAgent?: string, allowedPublicIps?: string[], modules?: string[]|null,
 *   headless?: boolean, stealth?: boolean, fingerprint?: object, allow?: string[],
 *   stealthOptions?: object, launchOptions?: object, contextOptions?: object }} options
 * @param {(session: { browser: object, context: object, page: object, tripwire: object,
 *   ctx: object, script: string, scriptHash: string, seed: string, gpuProfile: string }) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withStealthBrowser(options, fn) {
  if (typeof fn !== 'function') {
    throw new TypeError('withStealthBrowser(options, fn): fn must be an async function');
  }
  const settings = normalizeOptions(options);

  const session = {
    profile: settings.profile,
    fingerprint: settings.fingerprint,
    allowedPublicIps: settings.allowedPublicIps,
    userDataDir: null,
    browser: { headless: settings.headless },
  };
  const bag = buildLaunchOptions(session, {
    headless: settings.headless,
    ...(settings.launchOptions ?? {}),
  });
  const { launch, context: contextOptions } = splitLaunchOptions(bag);

  const browser = await chromium.launch(launch);
  try {
    // Tripwire first: the very first request a page makes must already be inspected.
    const context = await browser.newContext({
      ...contextOptions,
      ...(settings.contextOptions ?? {}),
    });
    const tripwire = createTripwire({ allow: settings.allow });
    await tripwire.install(context);

    const ctx = buildStealthContext(session, {
      seed: settings.seed,
      gpuProfile: settings.gpuProfile,
      modules: settings.modules,
      allowedPublicIps: settings.allowedPublicIps,
      profile: settings.profile,
    });
    let script = '';
    let scriptHash = '';
    if (settings.stealth) {
      const installed = await applyStealth(context, ctx, settings.stealthOptions);
      script = installed.script;
      scriptHash = installed.hash;
    } else {
      script = buildStealthScript(ctx, settings.stealthOptions);
      scriptHash = stealthScriptHash(script);
    }

    const page = await context.newPage();
    page.setDefaultTimeout(30000);
    return await fn({
      browser,
      context,
      page,
      tripwire,
      ctx,
      script,
      scriptHash,
      seed: settings.seed,
      gpuProfile: settings.gpuProfile,
      options: bag,
    });
  } finally {
    try {
      await browser.close();
    } catch {
      /* a crashed browser is already gone */
    }
  }
}

/**
 * Assert helper for tests: fail when anything tried to leave the machine.
 * @param {ReturnType<typeof createTripwire>} tripwire
 */
export function assertNoExternalRequests(tripwire) {
  if (tripwire.blocked.length > 0) {
    throw new Error(
      `the test tried to reach ${tripwire.blocked.length} external URL(s); the tripwire aborted them: ` +
        tripwire.blockedUrls.join(', '),
    );
  }
}

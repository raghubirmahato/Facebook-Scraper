/**
 * Launch hardening: every browser this project opens goes through these options.
 *
 * What is hardened and why
 * ------------------------
 * - `ignoreDefaultArgs: ['--enable-automation']` removes the flag Playwright adds that makes the
 *   browser advertise automation (`navigator.webdriver`, an infobar and a `--enable-automation` in
 *   `chrome://version`). `--disable-blink-features=AutomationControlled` stops Blink from setting the
 *   `AutomationControlled` feature in the first place, so `navigator.webdriver === false` natively and
 *   the in-page patch is only defence in depth.
 * - `--user-agent` (not just `navigator.userAgent`) is set, because the in-page patch cannot change
 *   the HTTP `User-Agent` header. A page that compares its UA header with `navigator.userAgent` must
 *   see one coherent string.
 * - `locale`, `timezoneId`, `--lang`-equivalent `Accept-Language` header, viewport and
 *   `deviceScaleFactor` all come from the *same* fingerprint the injection modules patch into
 *   `navigator`, `screen` and `Intl` — one source of truth.
 * - A proxy is validated and passed per context, never as a global browser flag, so profile rotation
 *   cannot leak a previous profile's egress.
 *
 * `buildLaunchOptions()` is pure (no browser needed, unit-testable); `launchStealthContext()` is the
 * only function here that touches Playwright.
 */
import path from 'node:path';

import { chromium } from 'playwright';

import { PROXY_PROTOCOLS, isPlainObject } from '../config.js';
import { ensureDir } from '../util/paths.js';
import { StealthError, applyStealth, buildStealthContext, loadBuiltinModules, resolveUserAgent } from './manager.js';

// Re-exported so command modules can resolve a session and launch in one import.
// (The implementation lives in src/session/store.js; this keeps the public launch surface complete.)
export { resolveSession } from '../session/store.js';

/**
 * Arguments every stealth launch carries. Deliberately conservative: background throttling and
 * occlusion flags stop a minimised or headless window from freezing timers mid-scrape, and nothing
 * here changes rendering or colour output (that would move the canvas fingerprint).
 */
export const BASE_STEALTH_ARGS = Object.freeze([
  '--disable-blink-features=AutomationControlled',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
  '--disable-features=Translate,MediaRouter,OptimizationHints,CalculateNativeWinOcclusion',
  '--disable-component-update',
  '--disable-default-apps',
]);

/** Playwright's default automation flag. `--enable-automation` must never reach the browser. */
export const AUTOMATION_FLAG = '--enable-automation';

/** Chromium only understands `socks5://`; `socks5h` (remote DNS) is the same behaviour there. */
const PROXY_PROTOCOL_ALIASES = Object.freeze({ socks5h: 'socks5' });

function asString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/**
 * Normalize a proxy config into Playwright's `{ server, username?, password? }`.
 *
 * Accepts the profile's `{ server, username, password }` object or a bare URL string. Credentials
 * embedded in the URL are refused: they would end up in logs and evidence.
 *
 * @param {object|string|null|undefined} proxy
 * @param {string} [field]
 * @returns {{ server: string, username?: string, password?: string } | undefined}
 */
export function normalizeProxy(proxy, field = 'proxy') {
  if (proxy === undefined || proxy === null) return undefined;
  let server;
  let username = null;
  let password = null;
  if (typeof proxy === 'string') {
    server = proxy;
  } else if (isPlainObject(proxy)) {
    if (proxy.enabled === false) return undefined;
    server = proxy.server;
    username = asString(proxy.username);
    password = typeof proxy.password === 'string' ? proxy.password : null;
  } else {
    throw new StealthError(`${field} must be an object or a URL string`, {
      code: 'STEALTH_PROXY_INVALID',
      field,
    });
  }
  const serverText = asString(server);
  if (!serverText) {
    throw new StealthError(`${field}.server is required when a proxy is configured`, {
      code: 'STEALTH_PROXY_INVALID',
      field: `${field}.server`,
    });
  }
  if (/\s/.test(serverText)) {
    throw new StealthError(`${field}.server must not contain whitespace`, {
      code: 'STEALTH_PROXY_INVALID',
      field: `${field}.server`,
    });
  }
  let url;
  try {
    url = new URL(serverText);
  } catch {
    throw new StealthError(
      `${field}.server must be a full URL such as "http://127.0.0.1:8080" (got ${JSON.stringify(serverText)})`,
      { code: 'STEALTH_PROXY_INVALID', field: `${field}.server` },
    );
  }
  const protocol = url.protocol.replace(/:$/, '').toLowerCase();
  if (!PROXY_PROTOCOLS.includes(protocol)) {
    throw new StealthError(
      `${field}.server protocol must be one of ${PROXY_PROTOCOLS.join(', ')} (got "${protocol}")`,
      { code: 'STEALTH_PROXY_INVALID', field: `${field}.server` },
    );
  }
  if (url.username !== '' || url.password !== '') {
    throw new StealthError(
      `${field}.server must not embed credentials; use ${field}.username / ${field}.password so they stay redactable`,
      { code: 'STEALTH_PROXY_INVALID', field: `${field}.server` },
    );
  }
  if (!url.hostname) {
    throw new StealthError(`${field}.server must include a host`, {
      code: 'STEALTH_PROXY_INVALID',
      field: `${field}.server`,
    });
  }
  if (username === null && password !== null) {
    throw new StealthError(`${field}.username is required when ${field}.password is set`, {
      code: 'STEALTH_PROXY_INVALID',
      field: `${field}.username`,
    });
  }
  const effective = PROXY_PROTOCOL_ALIASES[protocol] ?? protocol;
  const result = { server: `${effective}://${url.host}` };
  if (username !== null && username !== '') result.username = username;
  if (password !== null && password !== '') result.password = password;
  return result;
}

/** `['en-US','en']` -> `'en-US,en;q=0.9'`, the header a real Chrome sends. */
export function acceptLanguageHeader(languages) {
  const list = Array.isArray(languages) && languages.length > 0 ? languages : ['en-US', 'en'];
  return list
    .map((tag, index) => {
      if (index === 0) return tag;
      const q = Math.max(0.1, 1 - index * 0.1);
      return `${tag};q=${q.toFixed(1)}`;
    })
    .join(',');
}

function sessionParts(session) {
  const source = isPlainObject(session) ? session : {};
  const profile = isPlainObject(source.profile) ? source.profile : null;
  const fingerprint = isPlainObject(source.fingerprint)
    ? source.fingerprint
    : isPlainObject(source.fingerprintCfg)
      ? source.fingerprintCfg
      : isPlainObject(profile?.fingerprint)
        ? profile.fingerprint
        : isPlainObject(source.gpuProfile) || typeof source.gpuProfile === 'string'
          ? source
          : {};
  const browser = isPlainObject(source.browser)
    ? source.browser
    : isPlainObject(profile?.browser)
      ? profile.browser
      : {};
  return {
    fingerprint,
    browser,
    proxy: source.proxy ?? profile?.proxy ?? null,
    userDataDir: asString(source.userDataDir) ?? asString(profile?.userDataDir) ?? null,
  };
}

/**
 * Build the option bag for `chromium.launch()` / `chromium.launchPersistentContext()`.
 *
 * @param {object} session profile (as returned by `resolveProfile`), a session record merged with its
 *   profile, or a raw `{ fingerprint, proxy, browser }` object
 * @param {{ headless?: boolean, stripDefaultArgs?: string[], extraArgs?: string[],
 *   viewport?: { width: number, height: number } }} [options]
 * @returns {object} launch + context options, ready to spread into Playwright
 */
export function buildLaunchOptions(session, options = {}) {
  const parts = sessionParts(session);
  const settings = isPlainObject(options) ? options : {};
  const fingerprint = parts.fingerprint ?? {};
  const browserConfig = parts.browser ?? {};

  const headless =
    typeof settings.headless === 'boolean'
      ? settings.headless
      : typeof browserConfig.headless === 'boolean'
        ? browserConfig.headless
        : true;

  const screenSource = isPlainObject(fingerprint.screen) ? fingerprint.screen : {};
  const positive = (value, fallback) => (Number.isFinite(value) && value > 0 ? value : fallback);
  const screen = {
    width: positive(screenSource.width, 1920),
    height: positive(screenSource.height, 1080),
    colorDepth: positive(screenSource.colorDepth, 24),
    devicePixelRatio: positive(screenSource.devicePixelRatio, 1),
  };
  const viewport = isPlainObject(settings.viewport)
    ? { width: settings.viewport.width, height: settings.viewport.height }
    : isPlainObject(browserConfig.viewport)
      ? { width: browserConfig.viewport.width, height: browserConfig.viewport.height }
      : { width: Math.round(screen.width), height: Math.round(screen.height) };
  if (
    !Number.isFinite(viewport.width) ||
    !Number.isFinite(viewport.height) ||
    viewport.width <= 0 ||
    viewport.height <= 0
  ) {
    throw new StealthError('viewport needs positive numeric width and height', {
      code: 'STEALTH_LAUNCH_INVALID',
      field: 'viewport',
    });
  }

  const stripDefaultArgs = new Set([AUTOMATION_FLAG]);
  for (const extra of Array.isArray(settings.stripDefaultArgs) ? settings.stripDefaultArgs : []) {
    if (typeof extra === 'string' && extra.startsWith('--')) stripDefaultArgs.add(extra);
  }

  const args = [...BASE_STEALTH_ARGS];
  const configuredArgs = Array.isArray(browserConfig.args) ? browserConfig.args : [];
  for (const entry of configuredArgs) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new StealthError('browser.args entries must be non-empty strings', {
        code: 'STEALTH_LAUNCH_INVALID',
        field: 'browser.args',
      });
    }
    if (!entry.startsWith('--')) {
      throw new StealthError(`browser.args entries must start with "--" (got ${JSON.stringify(entry)})`, {
        code: 'STEALTH_LAUNCH_INVALID',
        field: 'browser.args',
      });
    }
    args.push(entry.trim());
  }
  if (args.includes(AUTOMATION_FLAG)) {
    throw new StealthError(`${AUTOMATION_FLAG} must never be passed explicitly: it is the flag this suite removes`, {
      code: 'STEALTH_LAUNCH_INVALID',
      field: 'browser.args',
    });
  }
  for (const extra of Array.isArray(settings.extraArgs) ? settings.extraArgs : []) {
    if (typeof extra === 'string' && extra.startsWith('--') && !args.includes(extra)) args.push(extra);
  }

  const languages =
    Array.isArray(fingerprint.languages) && fingerprint.languages.length > 0
      ? fingerprint.languages.map((tag) => String(tag))
      : ['en-US', 'en'];

  const launchOptions = {
    headless,
    ignoreDefaultArgs: [...stripDefaultArgs],
    args,
    locale: asString(fingerprint.locale) ?? 'en-US',
    userAgent: resolveUserAgent(
      { ...fingerprint, platform: fingerprint.platform ?? 'Win32' },
      fingerprint.platform ?? 'Win32',
    ),
    viewport,
    screen: { width: Math.round(screen.width), height: Math.round(screen.height) },
    deviceScaleFactor:
      Number.isFinite(screen.devicePixelRatio) && screen.devicePixelRatio > 0 ? screen.devicePixelRatio : 1,
    colorScheme: 'light',
    extraHTTPHeaders: { 'Accept-Language': acceptLanguageHeader(languages) },
    javaScriptEnabled: true,
  };

  const timezone = asString(fingerprint.timezone);
  if (timezone !== null) launchOptions.timezoneId = timezone;

  const proxy = normalizeProxy(parts.proxy, 'proxy');
  if (proxy) launchOptions.proxy = proxy;

  if (Number.isFinite(browserConfig.slowMo) && browserConfig.slowMo > 0) {
    launchOptions.slowMo = browserConfig.slowMo;
  }
  if (asString(browserConfig.channel)) {
    launchOptions.channel = asString(browserConfig.channel);
  }

  return launchOptions;
}

/**
 * Register the five built-in injection modules before composing the script.
 *
 * Runtime launches are deliberately tolerant (`strict: false`): a delivery with one module missing
 * still opens a hardened browser instead of refusing to start, and the missing names are reported to
 * the caller so `stealth:check` (which loads strictly) is the gate that catches an incomplete suite.
 *
 * @param {{ loadModules?: boolean }} settings
 * @returns {Promise<{ loaded: string[], missing: string[] }>}
 */
async function ensureModules(settings) {
  if (settings.loadModules === false) return { loaded: [], missing: [] };
  const loaded = await loadBuiltinModules({ strict: false });
  const missing = ['base', 'webgl', 'canvas', 'audio', 'webrtc'].filter((name) => !loaded.includes(name));
  return { loaded, missing };
}

/**
 * Launch a stealth-wrapped persistent context for one profile.
 *
 * The persistent context keeps cookies/localStorage on disk (login survives a restart) while the
 * init script is registered **before** the first navigation, so no page ever renders unpatched.
 *
 * @param {object} session profile or session record (must resolve a `userDataDir` and a seed)
 * @param {{ headless?: boolean, stealth?: boolean, stealthOptions?: object, loadModules?: boolean,
 *   launchOptions?: object, overrides?: object }} [options]
 * @returns {Promise<{ context: import('playwright').BrowserContext, options: object,
 *   stealthContext: object, scriptHash: string, userDataDir: string, modules: string[],
 *   missingModules: string[], close: () => Promise<void> }>}
 */
export async function launchStealthContext(session, options = {}) {
  const settings = isPlainObject(options) ? options : {};
  const parts = sessionParts(session);
  if (!parts.userDataDir) {
    throw new StealthError('launchStealthContext needs a profile with a userDataDir', {
      code: 'STEALTH_LAUNCH_INVALID',
      field: 'userDataDir',
    });
  }
  const userDataDir = path.resolve(parts.userDataDir);
  ensureDir(userDataDir);

  const launchOptions = buildLaunchOptions(session, {
    headless: settings.headless,
    ...(isPlainObject(settings.launchOptions) ? settings.launchOptions : {}),
  });
  const stealthContext = buildStealthContext(session, isPlainObject(settings.overrides) ? settings.overrides : {});
  const modules = await ensureModules(settings);

  const context = await chromium.launchPersistentContext(userDataDir, launchOptions);
  const timeout = Number.isFinite(parts.browser?.timeoutMs) && parts.browser.timeoutMs > 0
    ? parts.browser.timeoutMs
    : 45000;
  context.setDefaultTimeout(timeout);
  context.setDefaultNavigationTimeout(timeout);

  let installed = { applied: false, hash: '' };
  if (settings.stealth !== false) {
    const result = await applyStealth(context, stealthContext, settings.stealthOptions);
    installed = { applied: result.applied, hash: result.hash };
  }

  return {
    context,
    options: launchOptions,
    stealthContext,
    scriptHash: installed.hash,
    userDataDir,
    modules: modules.loaded,
    missingModules: modules.missing,
    close: async () => {
      try {
        await context.close();
      } catch {
        /* a context that crashed is already closed */
      }
    },
  };
}

/**
 * Option keys Playwright accepts on `browser.newContext()` rather than on `browserType.launch()`.
 * `buildLaunchOptions()` returns one bag so `launchPersistentContext()` can take it whole; a
 * non-persistent launch must split it.
 */
const CONTEXT_OPTION_KEYS = Object.freeze([
  'viewport',
  'screen',
  'deviceScaleFactor',
  'locale',
  'timezoneId',
  'userAgent',
  'extraHTTPHeaders',
  'colorScheme',
  'javaScriptEnabled',
  'permissions',
  'proxy',
  'baseURL',
  'storageState',
  'geolocation',
  'httpCredentials',
  'offline',
  'hasTouch',
  'isMobile',
  'bypassCSP',
  'ignoreHTTPSErrors',
  'acceptDownloads',
]);

/**
 * Split a `buildLaunchOptions()` bag into `{ launch, context }`.
 * @param {object} bag
 * @returns {{ launch: object, context: object }}
 */
export function splitLaunchOptions(bag) {
  const source = isPlainObject(bag) ? bag : {};
  const launch = {};
  const context = {};
  for (const [key, value] of Object.entries(source)) {
    if (CONTEXT_OPTION_KEYS.includes(key)) context[key] = value;
    else launch[key] = value;
  }
  return { launch, context };
}

/**
 * Launch a normal (non-persistent) stealth browser + context.
 *
 * Used by `stealth:check`, the browser tests and any run that does not need on-disk profile state.
 *
 * @param {object} session profile or session record
 * @param {{ headless?: boolean, stealth?: boolean, stealthOptions?: object, launchOptions?: object,
 *   overrides?: object, contextOptions?: object }} [options]
 * @returns {Promise<{ browser: import('playwright').Browser, context: import('playwright').BrowserContext,
 *   options: object, stealthContext: object, scriptHash: string, close: () => Promise<void> }>}
 */
export async function launchStealthBrowser(session, options = {}) {
  const settings = isPlainObject(options) ? options : {};
  const parts = sessionParts(session);
  const bag = buildLaunchOptions(session, {
    headless: settings.headless,
    ...(isPlainObject(settings.launchOptions) ? settings.launchOptions : {}),
  });
  const { launch, context: contextOptions } = splitLaunchOptions(bag);
  const stealthContext = buildStealthContext(session, isPlainObject(settings.overrides) ? settings.overrides : {});
  const modules = await ensureModules(settings);

  const browser = await chromium.launch(launch);
  let context;
  try {
    context = await browser.newContext({
      ...contextOptions,
      ...(isPlainObject(settings.contextOptions) ? settings.contextOptions : {}),
    });
  } catch (error) {
    await browser.close().catch(() => {});
    throw error;
  }
  const timeout = Number.isFinite(parts.browser?.timeoutMs) && parts.browser.timeoutMs > 0
    ? parts.browser.timeoutMs
    : 45000;
  context.setDefaultTimeout(timeout);
  context.setDefaultNavigationTimeout(timeout);

  let installed = { applied: false, hash: '' };
  if (settings.stealth !== false) {
    const result = await applyStealth(context, stealthContext, settings.stealthOptions);
    installed = { applied: result.applied, hash: result.hash };
  }

  return {
    browser,
    context,
    options: bag,
    stealthContext,
    scriptHash: installed.hash,
    modules: modules.loaded,
    missingModules: modules.missing,
    close: async () => {
      try {
        await context.close();
      } catch {
        /* already closed */
      }
      try {
        await browser.close();
      } catch {
        /* already closed */
      }
    },
  };
}

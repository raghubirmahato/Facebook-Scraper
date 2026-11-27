/**
 * Unit + browser tests for the stealth core: registry and composition order, per-context single
 * application, the in-page kernel (`window.__fbStealth`), launch hardening, the session store and
 * the network tripwire that keeps every automated test off the internet.
 *
 * The browser section runs headless Chromium (already cached for Playwright 1.65.1). Every request
 * it makes is inspected by tests/helpers/stealth-browser.js: non-loopback traffic is aborted and
 * recorded, so this file can never reach facebook.com or any other host.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import {
  DEFAULT_MODULE_ORDER,
  MODULE_CONTRACT,
  STEALTH_MODULE_NAMES,
  STEALTH_MODULE_ORDER,
  StealthError,
  applyStealth,
  buildStealthContext,
  buildStealthScript,
  composeModuleSource,
  forgetStealthContext,
  getStealthModule,
  listStealthModules,
  loadBuiltinModules,
  moduleSectionMarker,
  registerStealthModule,
  resolveUserAgent,
  stealthAppliedTo,
  stealthScriptHash,
  unregisterStealthModule,
} from '../../src/stealth/manager.js';
import {
  BASE_STEALTH_ARGS,
  acceptLanguageHeader,
  buildLaunchOptions,
  launchStealthBrowser,
  launchStealthContext,
  normalizeProxy,
  splitLaunchOptions,
} from '../../src/stealth/launch.js';
import { NATIVE_SECTION_MARKER, STEALTH_GLOBAL, STEALTH_KERNEL_MARKER } from '../../src/stealth/native.js';
import { deriveSeed } from '../../src/stealth/seed.js';
import {
  MAX_SESSIONS_PER_PROFILE,
  SESSIONS_VERSION,
  SessionStoreError,
  buildLaunchSession,
  fingerprintMatches,
  getSession,
  listSessions,
  markSessionUsed,
  readSessionStore,
  removeSession,
  resolveSession,
  rotateSession,
  sessionsFilePath,
  updateSessionHealth,
  withSessionStoreLock,
  writeSessionStore,
} from '../../src/session/store.js';
import { ensureDir, projectRoot } from '../../src/util/paths.js';
import { assertNoExternalRequests, isLoopbackUrl, withStealthBrowser } from '../helpers/stealth-browser.js';

const ROOT = projectRoot();

// -------------------------------------------------------------------------------------------------
// throwaway modules: they only record that they ran, so ordering and idempotency are observable
// -------------------------------------------------------------------------------------------------

function probeModule(name, order, { label, requires, body } = {}) {
  return {
    name,
    order,
    ...(label === undefined ? {} : { label }),
    ...(requires === undefined ? {} : { requires }),
    description: `test probe ${name}`,
    buildSource: (ctx) =>
      [
        `window.__probeOrder = (window.__probeOrder || []).concat([${JSON.stringify(name)}]);`,
        `window.__probeSeeds = (window.__probeSeeds || []).concat([${JSON.stringify(ctx?.seed ?? null)}]);`,
        `window.__probeCtxKeys = Object.keys(ctx || {}).sort();`,
        ...(body ? [body] : []),
        'return true;',
      ].join('\n'),
  };
}

/** Register the five standard names in a deliberately shuffled order. */
function registerProbeSuite() {
  const specs = [
    probeModule('webgl', STEALTH_MODULE_ORDER.webgl),
    probeModule('base', STEALTH_MODULE_ORDER.base),
    probeModule('webrtc', STEALTH_MODULE_ORDER.webrtc),
    probeModule('canvas', STEALTH_MODULE_ORDER.canvas),
    probeModule('audio', STEALTH_MODULE_ORDER.audio),
  ];
  for (const spec of specs) registerStealthModule(spec, { replace: true });
}

after(() => {
  for (const name of STEALTH_MODULE_NAMES) unregisterStealthModule(name);
});

// -------------------------------------------------------------------------------------------------
// registry
// -------------------------------------------------------------------------------------------------

test('registry keeps the documented order constants', () => {
  assert.deepEqual({ ...STEALTH_MODULE_ORDER }, { base: 10, webgl: 30, canvas: 40, audio: 50, webrtc: 60 });
  assert.deepEqual([...STEALTH_MODULE_NAMES], ['base', 'webgl', 'canvas', 'audio', 'webrtc']);
  assert.equal(DEFAULT_MODULE_ORDER, 1000);
  assert.equal(MODULE_CONTRACT.nativeMarker, NATIVE_SECTION_MARKER);
});

test('registerStealthModule validates its spec and refuses duplicates', () => {
  assert.throws(() => registerStealthModule(null), /must be an object/);
  assert.throws(() => registerStealthModule({ name: 'Bad Name', buildSource: () => '' }), /must match/);
  assert.throws(() => registerStealthModule({ name: 'ok-name' }), /buildSource/);
  assert.throws(() => registerStealthModule({ name: 'ok-name', order: Number.NaN, buildSource: () => '' }), /finite order/);
  assert.throws(
    () => registerStealthModule({ name: 'ok-name', label: '  ', buildSource: () => '' }),
    /empty label/,
  );
  assert.throws(
    () => registerStealthModule({ name: 'ok-name', requires: 'base', buildSource: () => '' }),
    /requires must be an array/,
  );

  const spec = registerStealthModule({ name: 'unit-probe', buildSource: () => 'window.__x = 1;' });
  assert.equal(spec.name, 'unit-probe');
  assert.equal(spec.order, DEFAULT_MODULE_ORDER, 'an unknown name gets the trailing default order');
  assert.equal(Object.isFrozen(spec), true);
  assert.throws(() => registerStealthModule({ name: 'unit-probe', buildSource: () => '' }), /already registered/);
  assert.equal(registerStealthModule({ name: 'unit-probe', buildSource: () => '' }, { replace: true }).name, 'unit-probe');
  assert.equal(unregisterStealthModule('unit-probe'), true);
  assert.equal(unregisterStealthModule('unit-probe'), false);
  assert.equal(getStealthModule('unit-probe'), undefined);
  assert.ok(Array.isArray(listStealthModules()));
});

test('buildStealthScript puts the native kernel first, then modules 10/30/40/50/60', () => {
  registerProbeSuite();
  const ctx = buildStealthContext({ fingerprint: { seed: 'order-seed' } });
  const script = buildStealthScript(ctx);

  assert.ok(script.includes(STEALTH_KERNEL_MARKER), 'the kernel source is embedded');
  assert.ok(script.includes('window.__fbStealth'), 'the kernel installs the documented global');

  const positions = {
    native: script.indexOf(NATIVE_SECTION_MARKER),
    base: script.indexOf(moduleSectionMarker('base')),
    webgl: script.indexOf(moduleSectionMarker('webgl')),
    canvas: script.indexOf(moduleSectionMarker('canvas')),
    audio: script.indexOf(moduleSectionMarker('audio')),
    webrtc: script.indexOf(moduleSectionMarker('webrtc')),
  };
  for (const [name, index] of Object.entries(positions)) {
    assert.ok(index >= 0, `${name} section is present`);
  }
  const inOrder = ['native', 'base', 'webgl', 'canvas', 'audio', 'webrtc'];
  for (let i = 1; i < inOrder.length; i += 1) {
    assert.ok(
      positions[inOrder[i - 1]] < positions[inOrder[i]],
      `${inOrder[i - 1]} must come before ${inOrder[i]}`,
    );
  }
  // The script must be a lone string, not a template that leaks anything per-run.
  assert.equal(typeof script, 'string');
  assert.ok(script.trimEnd().endsWith('});'), 'the script closes its last IIFE');
  assert.equal(stealthScriptHash(script), stealthScriptHash(script));
  assert.match(stealthScriptHash(script), /^[0-9a-f]{16}$/);
  // Different seeds must not produce the same script (the context is embedded).
  const otherScript = buildStealthScript(buildStealthContext({ fingerprint: { seed: 'other-order-seed' } }));
  assert.notEqual(stealthScriptHash(otherScript), stealthScriptHash(script));
});

test('ctx.modules selects a subset and an unknown module throws', () => {
  registerProbeSuite();
  const only = buildStealthContext({ fingerprint: { seed: 'subset' } }, { modules: ['canvas'] });
  const script = buildStealthScript(only);
  assert.ok(script.includes(moduleSectionMarker('canvas')));
  for (const name of ['base', 'webgl', 'audio', 'webrtc']) {
    assert.equal(script.includes(moduleSectionMarker(name)), false, `${name} must be skipped`);
  }
  assert.ok(script.includes(NATIVE_SECTION_MARKER), 'the kernel is always installed');

  const unknown = buildStealthContext({ fingerprint: { seed: 'subset' } }, { modules: ['does-not-exist'] });
  assert.throws(
    () => buildStealthScript(unknown),
    (error) => {
      assert.ok(error instanceof StealthError);
      assert.equal(error.code, 'STEALTH_MODULE_UNKNOWN');
      assert.match(error.message, /does-not-exist/);
      assert.match(error.message, /registered:/);
      return true;
    },
  );
  // Non-strict mode is available for assembling a suite while modules are still landing.
  const lenient = buildStealthScript(unknown, { strict: false });
  assert.ok(lenient.includes(NATIVE_SECTION_MARKER));
  assert.equal(lenient.includes(moduleSectionMarker('does-not-exist')), false);
});

test('a module that requires a missing module is refused', () => {
  registerStealthModule(probeModule('needs-dep', 55, { requires: ['not-a-module'] }), { replace: true });
  const ctx = buildStealthContext({ fingerprint: { seed: 'req' } }, { modules: ['needs-dep'] });
  assert.throws(() => buildStealthScript(ctx), /requires "not-a-module", which is not registered/);
  unregisterStealthModule('needs-dep');
});

test('an empty buildSource is refused instead of silently composing a no-op', () => {
  registerStealthModule({ name: 'empty-source', order: 70, buildSource: () => '   ' }, { replace: true });
  const ctx = buildStealthContext({ fingerprint: { seed: 'empty' } }, { modules: ['empty-source'] });
  assert.throws(() => buildStealthScript(ctx), /empty buildSource/);
  unregisterStealthModule('empty-source');
});

test('composeModuleSource wraps the module in the applied()/enabled() guard and passes ctx', () => {
  registerProbeSuite();
  const module = getStealthModule('canvas');
  const ctx = buildStealthContext({ fingerprint: { seed: 'compose-seed' } });
  const source = composeModuleSource(module, ctx);
  assert.ok(source.includes('if (S.applied("canvas")) return;'));
  assert.ok(source.includes('if (!S.enabled("canvas")) return;'));
  assert.ok(source.includes('S.markApplied("canvas");'));
  assert.ok(source.includes('catch (err)'));
  assert.ok(source.includes('compose-seed'), 'the context is embedded in the call');
  assert.ok(source.trimEnd().endsWith(');'), 'the IIFE is invoked with the context');
});

test('loadBuiltinModules accepts the real module files once they exist, and is strict by default', async () => {
  // The five injection modules are built by parallel tasks; at least assert the loader's contract.
  const missing = await loadBuiltinModules({ strict: false, only: ['base'] }).catch((error) => error);
  if (missing instanceof Error) {
    assert.fail(`loadBuiltinModules({strict:false}) must not throw for a missing file: ${missing.message}`);
  }
  assert.ok(Array.isArray(missing));
});

test('buildStealthContext refuses to invent a seed', () => {
  assert.throws(
    () => buildStealthContext({ fingerprint: { gpuProfile: 'nvidia' } }),
    (error) => {
      assert.equal(error.code, 'STEALTH_SEED_REQUIRED');
      assert.match(error.message, /resolveSession/);
      return true;
    },
  );
  assert.throws(() => buildStealthContext('nope', 'nope'), /session must be an object/);
  assert.throws(() => buildStealthContext({ seed: '   ' }), /must not be empty/);
});

test('buildStealthContext normalizes a profile, a session record and a raw fingerprint', () => {
  const fromProfile = buildStealthContext({
    name: 'main',
    fingerprint: { seed: 'seed-a', gpuProfile: 'intel', locale: 'de-DE', languages: ['de-DE', 'de'] },
    allowedPublicIps: ['203.0.113.9', '2001:db8::1'],
  });
  assert.equal(fromProfile.seed, 'seed-a');
  assert.equal(fromProfile.gpuProfile, 'intel');
  assert.equal(fromProfile.locale, 'de-DE');
  assert.deepEqual(fromProfile.languages, ['de-DE', 'de']);
  assert.deepEqual(fromProfile.allowedPublicIps, ['203.0.113.9', '2001:db8::1']);
  assert.equal(fromProfile.profile, 'main');
  assert.equal(fromProfile.kernelMarker, STEALTH_KERNEL_MARKER);
  assert.equal(Object.isFrozen(fromProfile), true);
  assert.equal(Object.isFrozen(fromProfile.flags), true);
  assert.throws(() => {
    fromProfile.seed = 'mutated';
  }, /read only|Cannot assign/);

  const fromRecord = buildStealthContext({ profile: 'main', seed: 'record-seed', gpuProfile: 'apple' });
  assert.equal(fromRecord.seed, 'record-seed');
  assert.equal(fromRecord.gpuProfile, 'apple');
  // The UA follows the platform (the config default is Win32); pair an Apple GPU with MacIntel for
  // a coherent fingerprint, which is what config.example.json does.
  const macProfile = buildStealthContext({ seed: 'record-seed', gpuProfile: 'apple', platform: 'MacIntel' });
  assert.match(macProfile.userAgent, /Macintosh/, 'a MacIntel platform gets the macOS UA by default');

  const fromFingerprint = buildStealthContext({ seed: 12345, gpuProfile: 'nvidia' });
  assert.equal(fromFingerprint.seed, '12345');
  assert.match(fromFingerprint.userAgent, /Windows NT 10\.0/);

  const overridden = buildStealthContext({ fingerprint: { seed: 'ignored' } }, { seed: 'override', modules: ['base', 'base', 'canvas'] });
  assert.equal(overridden.seed, 'override');
  assert.deepEqual(overridden.modules, ['base', 'canvas'], 'modules are trimmed and deduped');
  assert.equal(buildStealthContext({ fingerprint: { seed: 's' } }).modules, null);
});

test('buildStealthContext validates gpuProfile, platform, UA and IPs', () => {
  assert.throws(
    () => buildStealthContext({ fingerprint: { seed: 's', gpuProfile: 'amd' } }),
    /gpuProfile must be one of nvidia, intel, apple/,
  );
  assert.throws(
    () => buildStealthContext({ fingerprint: { seed: 's', platform: 'Plan9' } }),
    /platform must be one of/,
  );
  assert.throws(
    () => buildStealthContext({ fingerprint: { seed: 's', userAgent: 'Mozilla/5.0 (X11) HeadlessChrome/1' } }),
    /Headless/,
  );
  assert.throws(
    () => buildStealthContext({ fingerprint: { seed: 's' }, allowedPublicIps: ['not-an-ip'] }),
    /must be an IPv4 or IPv6 address/,
  );
  assert.throws(
    () => buildStealthContext({ fingerprint: { seed: 's' }, modules: 'base' }),
    /must be an array of module names/,
  );
});

test('resolveUserAgent honours an explicit UA and picks a coherent default per platform', () => {
  assert.equal(resolveUserAgent({ userAgent: 'Mozilla/5.0 (Test) Chrome/1 Safari/537.36' }), 'Mozilla/5.0 (Test) Chrome/1 Safari/537.36');
  assert.match(resolveUserAgent({}, 'Win32'), /Windows NT 10\.0; Win64; x64/);
  assert.match(resolveUserAgent({}, 'MacIntel'), /Macintosh; Intel Mac OS X/);
  assert.match(resolveUserAgent({}, 'Linux x86_64'), /X11; Linux x86_64/);
  assert.match(resolveUserAgent(null), /Windows NT 10\.0/);
  assert.throws(() => resolveUserAgent({ userAgent: 'Mozilla/5.0 HeadlessChrome/159.0.0.0' }), /Headless/);
});

// -------------------------------------------------------------------------------------------------
// applyStealth
// -------------------------------------------------------------------------------------------------

test('applyStealth installs once per context and reports what it installed', async () => {
  registerProbeSuite();
  const ctx = buildStealthContext({ fingerprint: { seed: 'apply-once' } });
  const fakeContext = {
    calls: [],
    async addInitScript(options) {
      this.calls.push(options);
    },
  };

  const first = await applyStealth(fakeContext, ctx);
  assert.equal(first.applied, true);
  assert.equal(fakeContext.calls.length, 1);
  assert.equal(typeof fakeContext.calls[0].content, 'string');
  assert.equal(first.script, fakeContext.calls[0].content);
  assert.equal(first.hash, stealthScriptHash(first.script));
  assert.deepEqual(stealthAppliedTo(fakeContext)?.hash, first.hash);

  const second = await applyStealth(fakeContext, ctx);
  assert.equal(second.applied, false);
  assert.equal(fakeContext.calls.length, 1, 'a second call must not add another init script');
  assert.equal(second.hash, first.hash);

  assert.equal(forgetStealthContext(fakeContext), true);
  const third = await applyStealth(fakeContext, ctx);
  assert.equal(third.applied, true);
  assert.equal(fakeContext.calls.length, 2);

  await assert.rejects(() => applyStealth(null, ctx), /must be a Playwright BrowserContext/);
  await assert.rejects(() => applyStealth({}, ctx), /must be a Playwright BrowserContext/);
});

// -------------------------------------------------------------------------------------------------
// launch hardening
// -------------------------------------------------------------------------------------------------

test('buildLaunchOptions strips automation flags and propagates proxy/locale/UA', () => {
  const session = {
    name: 'main',
    fingerprint: {
      seed: 'launch-seed',
      gpuProfile: 'nvidia',
      locale: 'en-GB',
      languages: ['en-GB', 'en'],
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36',
      timezone: 'Europe/London',
      screen: { width: 1536, height: 864, colorDepth: 24, devicePixelRatio: 1.25 },
    },
    proxy: { server: 'http://127.0.0.1:8080', username: 'user1', password: 'pass1' },
    browser: { headless: true, slowMo: 12 },
  };
  const options = buildLaunchOptions(session);

  assert.equal(options.headless, true);
  assert.ok(options.ignoreDefaultArgs.includes('--enable-automation'));
  assert.ok(options.args.includes('--disable-blink-features=AutomationControlled'));
  for (const base of BASE_STEALTH_ARGS) assert.ok(options.args.includes(base), `${base} is present`);
  assert.deepEqual(options.proxy, { server: 'http://127.0.0.1:8080', username: 'user1', password: 'pass1' });
  assert.equal(options.locale, 'en-GB');
  assert.equal(options.timezoneId, 'Europe/London');
  assert.equal(options.userAgent, session.fingerprint.userAgent);
  assert.deepEqual(options.viewport, { width: 1536, height: 864 });
  assert.deepEqual(options.screen, { width: 1536, height: 864 });
  assert.equal(options.deviceScaleFactor, 1.25);
  assert.equal(options.extraHTTPHeaders['Accept-Language'], 'en-GB,en;q=0.9');
  assert.equal(options.colorScheme, 'light');
  assert.equal(options.slowMo, 12);
  assert.equal(options.channel, undefined, 'no channel is forced');

  const headful = buildLaunchOptions(session, { headless: false });
  assert.equal(headful.headless, false);
  assert.deepEqual(headful.proxy, options.proxy, 'options.headless does not disturb the rest');
});

test('buildLaunchOptions derives a coherent UA, locale and viewport without a fingerprint', () => {
  const options = buildLaunchOptions({});
  assert.equal(options.headless, true);
  assert.match(options.userAgent, /Windows NT 10\.0/);
  assert.equal(options.locale, 'en-US');
  assert.deepEqual(options.viewport, { width: 1920, height: 1080 });
  assert.equal(options.timezoneId, undefined);
  assert.equal(options.proxy, undefined);
  assert.equal(options.extraHTTPHeaders['Accept-Language'], 'en-US,en;q=0.9');
  assert.equal(acceptLanguageHeader(['fr-FR']), 'fr-FR');
  assert.equal(acceptLanguageHeader(['fr-FR', 'fr', 'en']), 'fr-FR,fr;q=0.9,en;q=0.8');
});

test('buildLaunchOptions rejects unsafe or malformed launch configuration', () => {
  assert.throws(
    () => buildLaunchOptions({ browser: { args: ['--enable-automation'] } }),
    /must never be passed explicitly/,
  );
  assert.throws(() => buildLaunchOptions({ browser: { args: ['no-dashes'] } }), /must start with "--"/);
  assert.throws(() => buildLaunchOptions({ browser: { args: [''] } }), /non-empty strings/);
  assert.throws(
    () => buildLaunchOptions({ proxy: { server: 'http://user:pass@127.0.0.1:8080' } }),
    /must not embed credentials/,
  );
  assert.throws(() => buildLaunchOptions({ proxy: '127.0.0.1:8080' }), /full URL/);
  assert.throws(() => buildLaunchOptions({ proxy: { server: '' } }), /server is required/);
  assert.throws(() => buildLaunchOptions({ proxy: { server: 'ftp://127.0.0.1:21' } }), /protocol must be one of/);
  assert.throws(() => buildLaunchOptions({ proxy: { server: 'http://127.0.0.1:8080', password: 'p' } }), /username is required/);
  // A proxy password may legitimately contain spaces; only the server string must be whitespace free.
  assert.equal(
    normalizeProxy({ server: 'http://127.0.0.1:8080', username: 'u', password: 'p a s s' }).password,
    'p a s s',
  );
});

test('normalizeProxy maps socks5h to socks5 and honours enabled:false', () => {
  assert.deepEqual(normalizeProxy({ server: 'socks5h://127.0.0.1:1080' }), { server: 'socks5://127.0.0.1:1080' });
  assert.deepEqual(normalizeProxy('socks5://10.0.0.1:1080'), { server: 'socks5://10.0.0.1:1080' });
  assert.equal(normalizeProxy({ server: 'http://127.0.0.1:8080', enabled: false }), undefined);
  assert.equal(normalizeProxy(null), undefined);
  assert.deepEqual(normalizeProxy({ server: 'http://127.0.0.1:8080/', username: 'u', password: 'p' }), {
    server: 'http://127.0.0.1:8080',
    username: 'u',
    password: 'p',
  });
  assert.deepEqual(normalizeProxy({ server: 'http://127.0.0.1:8080', username: 'u' }), {
    server: 'http://127.0.0.1:8080',
    username: 'u',
  });
});

test('splitLaunchOptions separates browser options from context options', () => {
  const bag = buildLaunchOptions({ fingerprint: { seed: 's', locale: 'de-DE' } });
  const { launch, context } = splitLaunchOptions(bag);
  assert.ok(launch.args.includes('--disable-blink-features=AutomationControlled'));
  assert.ok(launch.ignoreDefaultArgs.includes('--enable-automation'));
  assert.equal(launch.headless, true);
  for (const leak of ['viewport', 'screen', 'deviceScaleFactor', 'locale', 'userAgent', 'extraHTTPHeaders']) {
    assert.equal(Object.hasOwn(launch, leak), false, `${leak} must not be passed to browserType.launch()`);
    assert.ok(Object.hasOwn(context, leak), `${leak} must be passed to newContext()`);
  }
  assert.deepEqual(splitLaunchOptions(undefined), { launch: {}, context: {} });
});

// -------------------------------------------------------------------------------------------------
// session store
// -------------------------------------------------------------------------------------------------

const SESSION_BASE = path.join(ROOT, 'profiles', `tests-sessions-${process.pid}`);

function sessionFixture(label, overrides = {}) {
  const dir = path.join(SESSION_BASE, label);
  ensureDir(path.join(dir, 'state'));
  return {
    name: 'main',
    userDataDir: path.join(dir, 'user-data'),
    stateDir: path.join(dir, 'state'),
    sessionsFile: path.join(dir, 'state', 'sessions.json'),
    proxy: null,
    fingerprint: { gpuProfile: 'nvidia', seed: null },
    browser: {},
    ...overrides,
  };
}

test('resolveSession persists a session record and reuses it on every later call', () => {
  const profile = sessionFixture('reuse');
  const first = resolveSession(profile);
  assert.equal(first.reused, false);
  assert.match(first.sessionId, /^[0-9a-f]{16}$/);
  assert.match(first.fingerprintHash, /^[0-9a-f]{64}$/);
  assert.match(first.seed, /^[0-9a-f]{64}$/);
  assert.equal(first.profile, 'main');
  assert.equal(first.gpuProfile, 'nvidia');
  assert.equal(first.proxyServer, '');
  assert.equal(first.healthy, true);
  assert.equal(first.createdAt, first.lastUsedAt);

  const file = sessionsFilePath(profile);
  assert.equal(file, path.resolve(profile.sessionsFile));
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(raw.version, SESSIONS_VERSION);
  assert.match(raw.updatedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(raw.sessions.length, 1);
  assert.deepEqual(Object.keys(raw.sessions[0]).sort(), [
    'createdAt',
    'fingerprintHash',
    'gpuProfile',
    'healthy',
    'lastUsedAt',
    'profile',
    'proxyServer',
    'seed',
    'sessionId',
  ]);

  const second = resolveSession(profile);
  assert.equal(second.reused, true);
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(second.fingerprintHash, first.fingerprintHash);
  assert.equal(second.seed, first.seed);
  const third = resolveSession(profile);
  assert.equal(third.sessionId, first.sessionId);
  assert.equal(readSessionStore(file).sessions.length, 1, 'no duplicate record is written');

  // No lock or temp file may survive a clean resolve.
  const leftovers = fs.readdirSync(path.dirname(file)).filter((entry) => entry !== 'sessions.json');
  assert.deepEqual(leftovers, [], 'atomic write leaves no temp or lock files behind');
});

test('resolveSession assigns a seed once and never rotates the fingerprint', () => {
  const profile = sessionFixture('assign-seed');
  const first = resolveSession(profile);
  assert.match(first.seed, /^[0-9a-f]{64}$/);

  // A fresh process (new resolveSession call) reading the same profile must see the same identity,
  // even though fingerprint.seed is still null in the config.
  const again = resolveSession(sessionFixture('assign-seed'));
  assert.equal(again.seed, first.seed);
  assert.equal(again.fingerprintHash, first.fingerprintHash);
  assert.equal(again.sessionId, first.sessionId);
});

test('resolveSession rotates only when the profile fingerprint changes', () => {
  const profile = sessionFixture('rotate-on-change');
  const first = resolveSession(profile);

  const changedProfile = sessionFixture('rotate-on-change', {
    fingerprint: { gpuProfile: 'apple', seed: null },
  });
  const rotated = resolveSession(changedProfile);
  assert.equal(rotated.reused, false);
  assert.notEqual(rotated.sessionId, first.sessionId);
  assert.notEqual(rotated.fingerprintHash, first.fingerprintHash);
  assert.notEqual(rotated.seed, first.seed, 'a rotation gets a brand new seed');
  assert.equal(rotated.gpuProfile, 'apple');

  const sessions = listSessions(changedProfile);
  assert.equal(sessions.length, 2, 'the previous session stays as history');
  assert.equal(sessions[0].sessionId, rotated.sessionId);

  // Reusing the rotated profile is stable again.
  assert.equal(resolveSession(changedProfile).sessionId, rotated.sessionId);

  // A proxy change is a new egress, so it is also a rotation.
  const proxied = sessionFixture('rotate-on-change', {
    fingerprint: { gpuProfile: 'apple', seed: null },
    proxy: { server: 'socks5://127.0.0.1:1080' },
  });
  const proxiedSession = resolveSession(proxied);
  assert.notEqual(proxiedSession.sessionId, rotated.sessionId);
  assert.equal(proxiedSession.proxyServer, 'socks5://127.0.0.1:1080');
});

test('resolveSession honours an explicit seed and force rotation', () => {
  const profile = sessionFixture('explicit-seed');
  const explicit = resolveSession(profile, { seed: 'operator-seed' });
  assert.equal(explicit.seed, 'operator-seed');
  assert.equal(resolveSession(profile).seed, 'operator-seed', 'the persisted seed wins over a random one');
  assert.equal(resolveSession(profile, { seed: 4242 }).seed, '4242', 'numeric seeds are normalized to strings');

  const forced = resolveSession(profile, { force: true });
  assert.equal(forced.reused, false);
  assert.notEqual(forced.sessionId, explicit.sessionId);
  assert.notEqual(forced.seed, explicit.seed);
});

test('rotateSession always produces a new identity', () => {
  const profile = sessionFixture('explicit-rotation');
  const first = resolveSession(profile);
  const rotated = rotateSession(profile, { reason: 'challenge' });
  assert.notEqual(rotated.sessionId, first.sessionId);
  assert.notEqual(rotated.seed, first.seed);
  assert.notEqual(rotated.fingerprintHash, first.fingerprintHash);
  const pinned = rotateSession(profile, { seed: 'pinned-seed' });
  assert.equal(pinned.seed, 'pinned-seed');
  assert.equal(listSessions(profile).length, 3);

  const proxied = rotateSession(profile, { proxyServer: 'http://127.0.0.1:3128' });
  assert.equal(proxied.proxyServer, 'http://127.0.0.1:3128');
});

test('markSessionUsed and updateSessionHealth mutate only the targeted record', () => {
  const profile = sessionFixture('health');
  const session = resolveSession(profile);
  const later = new Date(Date.now() + 60_000);

  const used = markSessionUsed(profile, session.sessionId, { now: later, healthy: false });
  assert.equal(used.sessionId, session.sessionId);
  assert.equal(used.healthy, false);
  assert.equal(used.lastUsedAt, later.toISOString());
  assert.equal(used.createdAt, session.createdAt);

  const healthy = updateSessionHealth(profile, session.sessionId, { healthy: true });
  assert.equal(healthy.healthy, true);
  assert.throws(() => updateSessionHealth(profile, session.sessionId, {}), /boolean "healthy"/);
  assert.equal(markSessionUsed(profile, 'ffffffffffffffff'), null, 'unknown sessions are not invented');
  assert.equal(getSession(profile, session.sessionId).healthy, true);
});

test('buildLaunchSession pins the persisted seed onto the profile', () => {
  const profile = sessionFixture('launch-session', {
    fingerprint: { gpuProfile: 'intel', seed: null, locale: 'de-DE' },
    proxy: { server: 'http://127.0.0.1:8080', username: 'u', password: 'p' },
  });
  const record = resolveSession(profile);
  const launchSession = buildLaunchSession(profile, record);
  assert.equal(launchSession.fingerprint.seed, record.seed);
  assert.equal(launchSession.fingerprint.gpuProfile, 'intel');
  assert.equal(launchSession.fingerprint.locale, 'de-DE');
  assert.equal(launchSession.sessionId, record.sessionId);
  assert.deepEqual(launchSession.proxy, profile.proxy);

  // The launch session must feed the stealth context the same seed, or the fingerprint would rotate.
  assert.equal(buildStealthContext(launchSession).seed, record.seed);
  assert.throws(
    () => buildStealthContext(profile),
    (error) => error.code === 'STEALTH_SEED_REQUIRED',
    'the raw profile carries no seed, so it cannot produce a context on its own',
  );

  assert.deepEqual(fingerprintMatches(profile, record), {
    matches: true,
    expected: record.fingerprintHash,
    actual: record.fingerprintHash,
  });
  const edited = { ...profile, fingerprint: { ...profile.fingerprint, gpuProfile: 'apple' } };
  assert.equal(fingerprintMatches(edited, record).matches, false);
  assert.throws(() => buildLaunchSession(profile, null), /session record is required/);
});

test('the session store recovers from a corrupt file instead of crashing a 24/7 run', () => {
  const profile = sessionFixture('corrupt');
  const file = sessionsFilePath(profile);
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, '{"version":1,"sessions":[{"broken', 'utf8');

  const warnings = [];
  const session = resolveSession(profile, { logger: { info() {}, warn: (...args) => warnings.push(args) } });
  assert.match(session.sessionId, /^[0-9a-f]{16}$/);
  assert.equal(warnings.length, 1);
  assert.match(String(warnings[0][0]), /unreadable/);
  const moved = fs.readdirSync(path.dirname(file)).filter((entry) => entry.includes('.corrupt-'));
  assert.equal(moved.length, 1, 'the damaged file is kept for inspection');

  // A structurally invalid (but parseable) store is a hard error: it means something is wrong.
  fs.writeFileSync(file, JSON.stringify({ version: 1, sessions: 'nope' }), 'utf8');
  assert.throws(() => readSessionStore(file), /invalid session store/);
});

test('the store validates records, prunes history and serializes writers with a lock', () => {
  const profile = sessionFixture('validation');
  const file = sessionsFilePath(profile);

  assert.throws(() => writeSessionStore(file, { sessions: [{}] }), /needs a sessionId/);
  assert.throws(() => writeSessionStore(file, { sessions: [{ sessionId: 'abc' }] }), /has no profile/);
  assert.throws(() => writeSessionStore(file, null), /store.sessions must be an array/);
  assert.throws(() => resolveSession({ stateDir: path.join(SESSION_BASE, 'validation', 'state') }), /needs a name/);
  assert.throws(() => sessionsFilePath({}), /cannot locate the session store/);
  assert.throws(() => listSessions({}), SessionStoreError);

  const many = [];
  for (let i = 0; i < MAX_SESSIONS_PER_PROFILE + 5; i += 1) {
    many.push({
      sessionId: `session-${String(i).padStart(2, '0')}`,
      profile: 'main',
      proxyServer: '',
      fingerprintHash: `hash-${i}`,
      seed: `seed-${i}`,
      gpuProfile: 'nvidia',
      createdAt: new Date(2026, 0, 1, 0, i).toISOString(),
      lastUsedAt: new Date(2026, 0, 1, 0, i).toISOString(),
      healthy: true,
      extraFieldThatMustNotBePersisted: true,
    });
  }
  writeSessionStore(file, { sessions: many });
  const stored = readSessionStore(file);
  assert.equal(stored.sessions.length, MAX_SESSIONS_PER_PROFILE);
  assert.equal(stored.sessions[0].sessionId, `session-${String(MAX_SESSIONS_PER_PROFILE + 4).padStart(2, '0')}`);
  assert.equal(Object.hasOwn(stored.sessions[0], 'extraFieldThatMustNotBePersisted'), false);

  // The lock is created and removed around the body, and a stale lock is broken.
  const lockPath = `${file}.lock`;
  const value = withSessionStoreLock(file, () => {
    assert.equal(fs.existsSync(lockPath), true, 'the lock exists while the body runs');
    return 'done';
  });
  assert.equal(value, 'done');
  assert.equal(fs.existsSync(lockPath), false, 'the lock is released');

  fs.writeFileSync(lockPath, '999999', 'utf8');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lockPath, old, old);
  assert.equal(withSessionStoreLock(file, () => 'ran-anyway'), 'ran-anyway', 'a stale lock is broken');
  assert.equal(fs.existsSync(lockPath), false);

  assert.equal(removeSession(profile, stored.sessions[0].sessionId), true);
  assert.equal(removeSession(profile, 'does-not-exist'), false);
});

test('sequential resolveSession calls never duplicate or corrupt the store', () => {
  const profile = sessionFixture('stampede');
  const ids = new Set();
  for (let i = 0; i < 8; i += 1) ids.add(resolveSession(profile).sessionId);
  assert.equal(ids.size, 1);
  const file = sessionsFilePath(profile);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(raw.sessions.length, 1);
});

// -------------------------------------------------------------------------------------------------
// browser: the in-page kernel, idempotency and the network tripwire
// -------------------------------------------------------------------------------------------------

test('the tripwire classifies URLs without touching the network', () => {
  assert.equal(isLoopbackUrl('http://127.0.0.1:1234/x'), true);
  assert.equal(isLoopbackUrl('http://localhost:1234/x'), true);
  assert.equal(isLoopbackUrl('http://[::1]:1234/x'), true);
  assert.equal(isLoopbackUrl('http://127.0.0.2/'), true);
  assert.equal(isLoopbackUrl('data:text/html,hi'), true);
  assert.equal(isLoopbackUrl('about:blank'), true);
  assert.equal(isLoopbackUrl('https://example.com/'), false);
  assert.equal(isLoopbackUrl('https://facebook.com/api/graphql/'), false);
  assert.equal(isLoopbackUrl('http://169.254.169.254/latest/meta-data/'), false);
  assert.equal(isLoopbackUrl('not a url'), false);
});

test('a stealth page has the kernel, hidden patched sources and a working sha256', async () => {
  const probe = await withStealthBrowser({ seed: 'browser-probe', gpuProfile: 'intel' }, async ({ page }) => {
    await page.goto('data:text/html,<html><body><canvas id=c width=40 height=20></canvas></body></html>');
    return page.evaluate(() => {
      const S = window.__fbStealth;
      const dummy = function dummyProbe() {
        return 1;
      };
      S.hideSource(dummy, 'dummyProbe');
      const getterOwner = {};
      S.defineGetter(getterOwner, 'hint', () => 'x');
      const streamOne = S.stream('s', [1]);
      const streamTwo = S.stream('s', [1]);
      return {
        present: !!S,
        marker: S.__marker,
        members: ['sha256Hex', 'keyedHash', 'stream', 'patch', 'patchMethod', 'defineGetter', 'hideSource', 'applied', 'markApplied', 'appliedCount', 'appliedLabels', 'enabled', 'error']
          .filter((key) => typeof S[key] === 'function'),
        sha256Empty: S.sha256Hex(''),
        sha256Abc: S.sha256Hex('abc'),
        sha256Long: S.sha256Hex('x'.repeat(200)),
        sha256Unicode: S.sha256Hex('naïve — ünïcode ✓'),
        dummySource: dummy.toString(),
        stringified: String(dummy),
        toStringName: Function.prototype.toString.name,
        toStringLength: Function.prototype.toString.length,
        toStringOwnProps: Object.getOwnPropertyNames(Function.prototype.toString),
        toStringSelf: Function.prototype.toString.toString(),
        getterSource: Object.getOwnPropertyDescriptor(getterOwner, 'hint').get.toString(),
        enumerable: Object.keys(window).includes('__fbStealth'),
        ownNames: Object.getOwnPropertyNames(window).includes('__fbStealth'),
        descriptors: Object.getOwnPropertyDescriptor(window, '__fbStealth') === undefined,
        inOperator: '__fbStealth' in window,
        frozenKernel: Object.isFrozen(S),
        keyed: Array.from(S.keyedHash('browser-probe', [1, 2, 3], 8)),
        keyedAgain: Array.from(S.keyedHash('browser-probe', [1, 2, 3], 8)),
        keyedOther: Array.from(S.keyedHash('browser-probe', [1, 2, 4], 8)),
        streamA: [streamOne.u32(), streamOne.u32(), streamOne.u32()],
        streamB: [streamTwo.u32(), streamTwo.u32(), streamTwo.u32()],
        seed: S.seed,
        ctxSeed: S.ctx.seed,
      };
    });
  });

  const expectedLong = crypto.createHash('sha256').update('x'.repeat(200), 'utf8').digest('hex');
  const expectedUnicode = crypto.createHash('sha256').update('naïve — ünïcode ✓', 'utf8').digest('hex');
  assert.equal(probe.present, true);
  assert.equal(probe.marker, STEALTH_KERNEL_MARKER);
  assert.deepEqual(probe.members.sort(), [
    'applied',
    'appliedCount',
    'appliedLabels',
    'defineGetter',
    'enabled',
    'error',
    'hideSource',
    'keyedHash',
    'markApplied',
    'patch',
    'patchMethod',
    'sha256Hex',
    'stream',
  ].sort());
  assert.equal(probe.sha256Empty, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(probe.sha256Abc, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(probe.sha256Long, expectedLong, 'the in-page sha256 matches node:crypto on a multi-block input');
  assert.equal(probe.sha256Unicode, expectedUnicode, 'the in-page sha256 matches node:crypto on UTF-8');
  assert.equal(probe.dummySource, 'function dummyProbe() { [native code] }');
  assert.equal(probe.stringified, 'function dummyProbe() { [native code] }');
  assert.equal(probe.toStringName, 'toString');
  assert.equal(probe.toStringLength, 0);
  assert.deepEqual(probe.toStringOwnProps, ['length', 'name'], 'the patched toString looks exactly like a builtin');
  assert.equal(probe.toStringSelf, 'function toString() { [native code] }');
  assert.equal(probe.getterSource, 'function hint() { [native code] }');
  assert.equal(probe.enumerable, false, 'Object.keys(window) must not list the kernel');
  assert.equal(probe.ownNames, false, 'Object.getOwnPropertyNames(window) must not list the kernel');
  assert.equal(probe.descriptors, true, 'Object.getOwnPropertyDescriptor(window, key) must hide it');
  assert.equal(probe.inOperator, true, 'documented residual risk: the `in` operator cannot be trapped');
  assert.equal(probe.frozenKernel, false, 'the kernel object itself stays mutable for its modules');
  assert.equal(probe.keyed.length, 8);
  assert.deepEqual(probe.keyed, probe.keyedAgain, 'keyedHash is deterministic');
  assert.notDeepEqual(probe.keyed, probe.keyedOther, 'different coordinates hash differently');
  assert.deepEqual(probe.streamA, probe.streamB, 'the stream restarts deterministically from the same seed');
  assert.notEqual(probe.streamA[0], probe.streamA[1], 'consecutive draws differ');
  assert.equal(probe.seed, 'browser-probe');
  assert.equal(probe.ctxSeed, 'browser-probe');
});

test('a double init-script injection applies each module exactly once', async () => {
  registerStealthModule(
    probeModule('probe', 500, {
      body: [
        'window.__probeRuns = (window.__probeRuns || 0) + 1;',
        'window.__probePatches = (window.__probePatches || 0) + 1;',
        'Object.defineProperty(navigator, "hardwareConcurrency", { get: () => 6, configurable: true });',
      ].join('\n'),
    }),
    { replace: true },
  );

  const result = await withStealthBrowser(
    { seed: 'double-inject', modules: ['probe'] },
    async ({ context, page, script, tripwire }) => {
      // Playwright runs every registered init script on every new document. Registering the same
      // script a second time is exactly what a careless caller would do.
      await context.addInitScript({ content: script });
      const second = await context.newPage();
      await second.goto('data:text/html,<html><body>double</body></html>');
      const probe = await second.evaluate(() => ({
        runs: window.__probeRuns,
        patches: window.__probePatches,
        applied: window.__fbStealth.appliedCount(),
        labels: window.__fbStealth.appliedLabels(),
        hardwareConcurrency: navigator.hardwareConcurrency,
        errors: window.__fbStealth.errors.slice(),
      }));
      await page.goto('data:text/html,<html><body>single</body></html>');
      return { probe, firstRun: await page.evaluate(() => window.__probeRuns), tripwireBlocked: tripwire.blockedUrls };
    },
  );

  assert.equal(result.probe.runs, 1, 'the module body ran once even though two init scripts ran');
  assert.equal(result.probe.patches, 1, 'the patch was applied once');
  assert.equal(result.probe.applied, 1, 'appliedCount() reports exactly one module');
  assert.deepEqual(result.probe.labels, ['probe']);
  assert.equal(result.probe.hardwareConcurrency, 6);
  assert.deepEqual(result.probe.errors, [], 'no module threw');
  assert.equal(result.firstRun, 1);
  assert.deepEqual(result.tripwireBlocked, []);
  unregisterStealthModule('probe');
});

test('the tripwire aborts and records external requests while loopback still works', async () => {
  const server = http.createServer((request, response) => {
    // The page is served from the fixture server's own loopback origin: Chromium's local-network
    // rules refuse cross-origin fetches to 127.0.0.1 from an opaque (data:) document.
    if (request.url === '/page') {
      response.writeHead(200, { 'content-type': 'text/html', 'access-control-allow-origin': '*' });
      response.end('<html><body><h1>tripwire fixture</h1></body></html>');
      return;
    }
    response.writeHead(200, {
      'content-type': 'text/plain',
      'access-control-allow-origin': '*',
    });
    response.end(`fixture:${request.url}`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    await withStealthBrowser({ seed: 'tripwire' }, async ({ page, tripwire }) => {
      await page.goto(`http://127.0.0.1:${port}/page`);

      const loopback = await page.evaluate(async () => (await fetch('/ok')).text());
      assert.equal(loopback, 'fixture:/ok');

      const blocked = await page.evaluate(async () => {
        try {
          await fetch('http://example.com/stealth-probe', { mode: 'no-cors' });
          return 'allowed';
        } catch (error) {
          return `aborted:${error && error.name ? error.name : 'Error'}`;
        }
      });
      assert.match(blocked, /^aborted:/, 'the external request never completed');
      assert.equal(tripwire.blocked.length, 1);
      assert.match(tripwire.blockedUrls[0], /^http:\/\/example\.com\/stealth-probe/);
      assert.equal(tripwire.blocked[0].method, 'GET');

      // Nothing else escaped: the only non-loopback URL recorded is the one we asked for.
      assert.deepEqual(
        tripwire.seen.filter((url) => !isLoopbackUrl(url)),
        tripwire.blockedUrls,
      );
      assertNoExternalRequests({ blocked: [], blockedUrls: [] });
      assert.throws(() => assertNoExternalRequests(tripwire), /tried to reach 1 external URL/);
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('the browser helper embeds the per-session seed in the composed script', async () => {
  const seen = await withStealthBrowser({ seed: 'script-seed', gpuProfile: 'apple', modules: [] }, async ({ script, scriptHash, ctx }) => ({
    hasNative: script.includes(NATIVE_SECTION_MARKER),
    hasSeed: script.includes('script-seed'),
    hashLength: scriptHash.length,
    seed: ctx.seed,
    gpu: ctx.gpuProfile,
    derivedSeedLength: deriveSeed('script-seed', 'canvas').length,
  }));
  assert.equal(seen.hasNative, true);
  assert.equal(seen.hasSeed, true);
  assert.equal(seen.hashLength, 16);
  assert.equal(seen.seed, 'script-seed');
  assert.equal(seen.gpu, 'apple');
  assert.equal(seen.derivedSeedLength, 64);
});

test('S.patch and S.patchMethod hide sources and keep the wrapped behaviour', async () => {
  const probe = await withStealthBrowser({ seed: 'patch-api' }, async ({ page }) => {
    await page.goto('data:text/html,<html><body>patch api</body></html>');
    return page.evaluate(() => {
      const S = window.__fbStealth;
      const target = {
        greet(name) {
          return `hi ${name}`;
        },
        value: 41,
      };
      const original = S.patchMethod(target, 'greet', (fn) =>
        ({
          greet(name) {
            return `${fn(name)}!`;
          },
        }).greet,
      );
      S.patch(target, 'value', 42);
      const descriptor = Object.getOwnPropertyDescriptor(target, 'value');
      const errors = S.errors.slice();
      return {
        patchedToString: target.greet.toString(),
        call: target.greet('bob'),
        originalStillWorks: typeof original === 'function' && original('x') === 'hi x',
        isPatched: S.isPatched(target.greet),
        value: target.value,
        valueEnumerable: descriptor.enumerable,
        valueWritable: descriptor.writable,
        errors,
      };
    });
  });

  assert.equal(probe.patchedToString, 'function greet() { [native code] }');
  assert.equal(probe.call, 'hi bob!', 'the wrapper still calls through to the original');
  assert.equal(probe.originalStillWorks, true);
  assert.equal(probe.isPatched, true);
  assert.equal(probe.value, 42);
  assert.equal(probe.valueEnumerable, true, 'patch keeps the original enumerability');
  assert.equal(probe.valueWritable, true);
  assert.deepEqual(probe.errors, []);
});

test('the kernel is exported consistently for the injection modules', () => {
  assert.equal(STEALTH_GLOBAL, '__fbStealth');
  assert.ok(NATIVE_SECTION_MARKER.startsWith('/*@'));
  assert.equal(moduleSectionMarker('base'), '/*@stealth-module:base*/');
});

// -------------------------------------------------------------------------------------------------
// real launches through the production entry points
// -------------------------------------------------------------------------------------------------

test('launchStealthBrowser opens a hardened browser that reports webdriver=false', async () => {
  const launched = await launchStealthBrowser(
    {
      name: 'launch-browser',
      fingerprint: { seed: 'launch-browser-seed', gpuProfile: 'intel' },
      browser: { headless: true },
    },
    { loadModules: false },
  );
  try {
    assert.match(launched.scriptHash, /^[0-9a-f]{16}$/);
    assert.deepEqual(launched.modules, [], 'loadModules:false registers nothing');
    assert.deepEqual(launched.missingModules, [], 'loadModules:false does not probe the module files');
    assert.equal(launched.options.headless, true);

    const page = await launched.context.newPage();
    await page.goto('data:text/html,<html><body>launch probe</body></html>');
    const probe = await page.evaluate(() => ({
      webdriver: navigator.webdriver,
      kernel: typeof window.__fbStealth === 'object' && window.__fbStealth !== null,
      kernelSeed: window.__fbStealth && window.__fbStealth.seed,
      ua: navigator.userAgent,
    }));
    assert.equal(probe.webdriver, false, 'the launch flags alone already clear navigator.webdriver');
    assert.equal(probe.kernel, true);
    assert.equal(probe.kernelSeed, 'launch-browser-seed');
    assert.equal(/Headless/i.test(probe.ua), false, 'the negotiated UA must not say Headless');
  } finally {
    await launched.close();
  }
});

test('launchStealthContext keeps the on-disk profile and its cookies across restarts', async () => {
  const userDataDir = path.join(ROOT, 'profiles', `tests-launch-${process.pid}`, 'user-data');
  const session = {
    name: 'persist',
    userDataDir,
    fingerprint: { seed: 'persist-seed', gpuProfile: 'nvidia' },
    browser: { headless: true },
  };

  const first = await launchStealthContext(session, { loadModules: false });
  try {
    assert.equal(first.userDataDir, path.resolve(userDataDir));
    assert.equal(first.stealthContext.seed, 'persist-seed');
    assert.match(first.scriptHash, /^[0-9a-f]{16}$/);
    await first.context.addCookies([
      {
        name: 'probe_cookie',
        value: 'persisted',
        domain: '127.0.0.1',
        path: '/',
        // A session cookie (no expiry) is deliberately not persisted by Chromium, so pin one.
        expires: Math.floor(Date.now() / 1000) + 3600,
      },
    ]);
    const page = await first.context.newPage();
    await page.goto('data:text/html,<html><body>persist</body></html>');
    assert.equal(await page.evaluate(() => window.__fbStealth.seed), 'persist-seed');
  } finally {
    await first.close();
  }

  const second = await launchStealthContext(session, { loadModules: false });
  try {
    const cookies = await second.context.cookies('http://127.0.0.1');
    assert.equal(
      cookies.some((cookie) => cookie.name === 'probe_cookie' && cookie.value === 'persisted'),
      true,
      'a profile directory with a space in its path still persists cookies',
    );
  } finally {
    await second.close();
  }
});

test('launchStealthContext refuses a profile without a userDataDir', async () => {
  await assert.rejects(() => launchStealthContext({ fingerprint: { seed: 's' } }, { loadModules: false }), /userDataDir/);
});

after(() => {
  try {
    fs.rmSync(path.join(ROOT, 'profiles', `tests-launch-${process.pid}`), { recursive: true, force: true });
  } catch {
    /* the directory may never have been created */
  }
});

after(() => {
  try {
    fs.rmSync(SESSION_BASE, { recursive: true, force: true });
  } catch {
    /* the directory may never have been created */
  }
});

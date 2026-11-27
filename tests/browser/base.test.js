/**
 * Real-browser tests for the `base` injection module (`src/stealth/base.js`).
 *
 * Every probe runs in Playwright's cached Chromium through `withStealthBrowser` with
 * `modules: ['base']`, so only this module's patches are measured. The fixture is served from
 * 127.0.0.1 — which is what makes the page a **secure context**, exactly like the https target:
 * `navigator.userAgentData` and `navigator.deviceMemory` only exist there in a real browser. The
 * harness' tripwire aborts and records any non-loopback request, so **no facebook.com traffic**
 * happens here (asserted at the end of every browser test).
 *
 * The assertions follow the module's acceptance criteria one by one:
 *   - `navigator.webdriver` is `false` (and lives on `Navigator.prototype`, not on the instance);
 *     no automation global matching `/cdc_|__pw_|__playwright|__nightmare/` survives on
 *     `window`, `document` or `navigator` — proven by planting debris from a module that runs
 *     *before* base;
 *   - `window.chrome` carries `loadTimes()`, `csi()` and `runtime` (stubs behave plausibly);
 *   - `navigator.plugins`/`navigator.mimeTypes` are the five-entry desktop-Chrome PDF table with the
 *     engine's own property/enumerability/prototype shape;
 *   - `navigator.languages`/`language`/`hardwareConcurrency`/`deviceMemory` come from the context
 *     (8 cores by default, 12 for the second profile) and `navigator.userAgentData` agrees with the
 *     UA and the HTTP header;
 *   - `permissions.query` is stable, coherent with `Notification.permission`, and still native-looking;
 *   - a second application of the composed script patches nothing twice (`applied('base')` once).
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import {
  BASE_LABEL,
  BASE_ORDER,
  BASE_STEP_NAMES,
  DEFAULT_PERMISSION_STATES,
  PLATFORM_HINTS,
  PLUGIN_TABLE,
  buildBasePlan,
  buildSource,
  default as baseModule,
} from '../../src/stealth/base.js';
import {
  STEALTH_MODULE_ORDER,
  buildStealthContext,
  buildStealthScript,
  getStealthModule,
  registerStealthModule,
  unregisterStealthModule,
} from '../../src/stealth/manager.js';
import { assertNoExternalRequests, withStealthBrowser } from '../helpers/stealth-browser.js';

const PAGE_HTML = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>base hardening fixture</title></head>
  <body><div id="app" data-fixture="base-hardening">ready</div></body>
</html>`;

/** Same page, but the automation attribute is already in the markup (a real chromedriver tell). */
const PRELOADED_ATTRIBUTE_HTML = `<!doctype html>
<html lang="en" webdriver="true" cdc="selenium">
  <head><meta charset="utf-8" /><title>base hardening fixture (attributes)</title></head>
  <body><div id="app" data-fixture="base-hardening">ready</div></body>
</html>`;

/** Names the acceptance criteria forbid anywhere reachable from page script. */
const AUTOMATION_PATTERN = /cdc_|__pw_|__playwright|__nightmare/i;

/** Modules registered by this file only (cleaned up in `after`). */
const TEMPORARY_MODULES = [];

/** @type {{ server: http.Server, origin: string, close: () => Promise<void> } | null} */
let fixture = null;

async function startFixtureServer() {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/echo') {
      const body = JSON.stringify({
        userAgent: request.headers['user-agent'] ?? null,
        acceptLanguage: request.headers['accept-language'] ?? null,
      });
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(body);
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(url.pathname === '/preloaded' ? PRELOADED_ATTRIBUTE_HTML : PAGE_HTML);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object', 'fixture server did not bind a TCP port');
  return {
    server,
    origin: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}

before(async () => {
  fixture = await startFixtureServer();
});

after(async () => {
  for (const name of TEMPORARY_MODULES.splice(0)) unregisterStealthModule(name);
  if (fixture) await fixture.close();
});

/** Navigate the stealth page to the loopback fixture (secure context, no external traffic). */
async function openFixture(page, path = '/') {
  assert.ok(fixture, 'the fixture server must be running');
  await page.goto(`${fixture.origin}${path}`, { waitUntil: 'domcontentloaded' });
  assert.equal(await page.locator('#app').innerText(), 'ready');
}

/** Register a throwaway module that runs *before* base and plants automation debris. */
function registerDebrisModule() {
  const name = 'automation-debris';
  registerStealthModule(
    {
      name,
      order: 1,
      label: name,
      description: 'test-only: plants automation globals so base can prove it removes them',
      buildSource: () =>
        [
          'window.cdc_adoQpoasnfa76pfcZLmcfl_Array = [1, 2, 3];',
          'window.$cdc_asdjflasutopfhvcZLmcfl_ = "chromedriver";',
          'window.__playwright = { version: "1.65.1" };',
          'window.__pwInitScripts = {};',
          'window.__nightmare = true;',
          'window.__driver_evaluate = function () {};',
          'window._selenium = "stale";',
          'document.$cdc_asdjflasutopfhvcZLmcfl_ = document.body;',
          'document.__playwright_probe = 1;',
          // An init script runs before the parser builds <html>, so the attribute is planted the way
          // an automation layer would: as soon as the element exists, and before base's own
          // DOMContentLoaded handler can run (this module is ordered before base).
          'document.addEventListener("DOMContentLoaded", function () {',
          '  document.documentElement.setAttribute("webdriver", "true");',
          '});',
        ].join('\n'),
    },
    { replace: true },
  );
  TEMPORARY_MODULES.push(name);
  return name;
}

// -------------------------------------------------------------------------------------------------
// plan (no browser)
// -------------------------------------------------------------------------------------------------

test('the base plan validates the context, is deterministic and embeds no secrets', () => {
  const ctx = buildStealthContext({ fingerprint: { seed: 'plan-seed' } }, { modules: [BASE_LABEL] });
  const plan = buildBasePlan(ctx);

  assert.equal(plan.userAgent, ctx.userAgent);
  assert.equal(plan.appVersion, ctx.userAgent.replace(/^Mozilla\//, ''), 'appVersion drops the Mozilla/ prefix like Chrome');
  assert.equal(plan.platform, 'Win32');
  assert.equal(plan.uaPlatform, 'Windows');
  assert.deepEqual(plan.languages, ['en-US', 'en']);
  assert.equal(plan.language, 'en-US');
  assert.equal(plan.hardwareConcurrency, 8);
  assert.equal(plan.deviceMemory, 8);
  assert.equal(plan.majorVersion, Number(/Chrome\/(\d+)\./.exec(ctx.userAgent)[1]));
  assert.equal(plan.uaFullVersion, /Chrome\/([\d.]+)/.exec(ctx.userAgent)[1]);
  assert.equal(plan.notificationPermission, 'default');
  assert.equal(plan.permissionStates.notifications, DEFAULT_PERMISSION_STATES.notifications);
  assert.equal(plan.plugins.length, 5);
  assert.equal(plan.mimeTypes.length, 2);
  assert.equal(plan.mimeTypes[0].pluginIndex, 0);

  // Brands must carry the UA's major version twice (Chromium + Google Chrome) and one GREASE entry.
  const branded = plan.brands.filter((entry) => !/not[\s\W_]*a?[\s\W_]*brand/i.test(entry.brand));
  assert.equal(branded.length, 2, 'exactly two non-GREASE brands');
  for (const entry of branded) assert.equal(entry.version, String(plan.majorVersion));
  assert.equal(plan.brands.filter((entry) => /not[\s\W_]*a?[\s\W_]*brand/i.test(entry.brand)).length, 1);
  assert.deepEqual(
    plan.fullVersionList.map((entry) => entry.brand).sort(),
    plan.brands.map((entry) => entry.brand).sort(),
    'brands and fullVersionList describe the same three brands',
  );
  assert.equal(
    plan.fullVersionList.find((entry) => entry.brand === 'Google Chrome').version,
    plan.uaFullVersion,
    'fullVersionList carries the full UA version',
  );

  // Determinism: the same context must compose a byte-identical script (no clock, no Math.random).
  assert.equal(buildSource(ctx), buildSource(ctx));
  assert.equal(buildStealthScript(ctx), buildStealthScript(ctx));
  const script = buildStealthScript(ctx);
  assert.ok(script.includes('/*@stealth-module:base*/'), 'the manager emits the base section marker');
  assert.ok(script.includes(JSON.stringify(plan.userAgent)), 'the UA literal is embedded');
  // The generated statements must be valid JavaScript on their own.
  assert.doesNotThrow(() => new Function('window', buildSource(ctx)));

  // Two sessions must not share a GREASE brand: the fingerprint has to differ across seeds.
  const otherPlan = buildBasePlan(
    buildStealthContext({ fingerprint: { seed: 'plan-seed-other' } }, { modules: [BASE_LABEL] }),
  );
  assert.notEqual(JSON.stringify(otherPlan.brands), JSON.stringify(plan.brands));

  // A locale outside `languages` is promoted to the front instead of contradicting the page.
  const localized = buildBasePlan(buildStealthContext({
    fingerprint: { seed: 'plan-seed', locale: 'de-DE', languages: ['en-US', 'en'] },
  }));
  assert.deepEqual(localized.languages, ['de-DE', 'en-US', 'en']);
  assert.equal(localized.language, 'de-DE');

  // The platform table is the single source of truth for `navigator.platform`/UA-CH.
  assert.deepEqual(Object.keys(PLATFORM_HINTS).sort(), ['Linux x86_64', 'MacIntel', 'Win32']);
  assert.equal(PLATFORM_HINTS.Win32.uaPlatform, 'Windows');
});

test('the base plan refuses contexts that cannot describe a real desktop Chrome', () => {
  const ctx = buildStealthContext({ fingerprint: { seed: 'reject-seed' } }, { modules: [BASE_LABEL] });

  assert.throws(() => buildBasePlan(null), /needs the stealth context object/);
  assert.throws(() => buildBasePlan([]), /needs the stealth context object/);
  assert.throws(() => buildBasePlan({ ...ctx, userAgent: '   ' }), /ctx\.userAgent must be a non-empty string/);
  assert.throws(
    () => buildBasePlan({ ...ctx, userAgent: 'Mozilla/5.0 HeadlessChrome/159.0.0.0 Safari/537.36' }),
    /containing "Headless"/,
  );
  assert.throws(
    () => buildBasePlan({ ...ctx, userAgent: 'Mozilla/5.0 (Macintosh) Version/17.0 Safari/605.1.15' }),
    /Chrome\/<version>/,
  );
  assert.throws(() => buildBasePlan({ ...ctx, platform: 'iPhone' }), /ctx\.platform must be one of/);
  assert.throws(() => buildBasePlan({ ...ctx, hardwareConcurrency: 0 }), /hardwareConcurrency must be between/);
  assert.throws(() => buildBasePlan({ ...ctx, hardwareConcurrency: 8.5 }), /must be an integer/);
  assert.throws(() => buildBasePlan({ ...ctx, deviceMemory: '8' }), /deviceMemory must be an integer/);
  assert.throws(() => buildBasePlan({ ...ctx, languages: [42] }), /languages entries must be strings/);
  assert.throws(() => buildBasePlan({ ...ctx, seed: '' }), /ctx\.seed is required/);

  // The module is registered under the documented name and order.
  const registered = getStealthModule(BASE_LABEL);
  assert.ok(registered, 'importing base.js registers the module');
  assert.equal(registered.order, STEALTH_MODULE_ORDER.base);
  assert.equal(registered.order, BASE_ORDER);
  assert.equal(registered.label, BASE_LABEL);
  assert.deepEqual([...BASE_STEP_NAMES], [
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
  assert.equal(baseModule.name, BASE_LABEL);
  assert.equal(PLUGIN_TABLE.length, 5);
  assert.deepEqual(
    PLUGIN_TABLE.map((entry) => entry.name),
    ['PDF Viewer', 'Chrome PDF Viewer', 'Chromium PDF Viewer', 'Microsoft Edge PDF Viewer', 'WebKit built-in PDF'],
  );
  for (const entry of PLUGIN_TABLE) {
    assert.equal(entry.filename, 'internal-pdf-viewer');
    assert.equal(entry.description, 'Portable Document Format');
    assert.deepEqual(entry.mimeTypes.map((mime) => mime.type), ['application/pdf', 'text/pdf']);
  }
});

// -------------------------------------------------------------------------------------------------
// navigator identity
// -------------------------------------------------------------------------------------------------

test('navigator.webdriver, UA, platform, languages, cores, memory and UA-CH agree with the context', { timeout: 120000 }, async () => {
  await withStealthBrowser({ modules: [BASE_LABEL], seed: 'identity-seed' }, async ({ page, ctx, tripwire }) => {
    await openFixture(page);

    const report = await page.evaluate(async () => {
      const descriptor = Object.getOwnPropertyDescriptor(Navigator.prototype, 'webdriver');
      const nativeSource = (value) => Function.prototype.toString.call(value);
      const highEntropy = await navigator.userAgentData.getHighEntropyValues([
        'platformVersion',
        'architecture',
        'bitness',
        'model',
        'uaFullVersion',
        'fullVersionList',
        'wow64',
      ]);
      const patchedGetterSources = {};
      for (const name of ['webdriver', 'languages', 'language', 'platform', 'hardwareConcurrency', 'deviceMemory', 'userAgent', 'appVersion', 'plugins', 'mimeTypes', 'pdfViewerEnabled', 'userAgentData']) {
        const entry = Object.getOwnPropertyDescriptor(Navigator.prototype, name);
        patchedGetterSources[name] = entry && typeof entry.get === 'function' ? nativeSource(entry.get) : null;
      }
      return {
        webdriver: navigator.webdriver,
        webdriverDescriptor: descriptor ? { enumerable: descriptor.enumerable, configurable: descriptor.configurable, hasGet: typeof descriptor.get === 'function' } : null,
        ownNavigatorProperties: Object.getOwnPropertyNames(navigator),
        userAgent: navigator.userAgent,
        appVersion: navigator.appVersion,
        platform: navigator.platform,
        languages: navigator.languages.slice(),
        languagesFrozen: Object.isFrozen(navigator.languages),
        languagesIdentityStable: navigator.languages === navigator.languages,
        language: navigator.language,
        hardwareConcurrency: navigator.hardwareConcurrency,
        deviceMemory: navigator.deviceMemory,
        userAgentData: navigator.userAgentData
          ? {
              brands: navigator.userAgentData.brands.map((entry) => ({ brand: entry.brand, version: entry.version })),
              mobile: navigator.userAgentData.mobile,
              platform: navigator.userAgentData.platform,
              tag: Object.prototype.toString.call(navigator.userAgentData),
              json: navigator.userAgentData.toJSON(),
              sources: {
                brands: nativeSource(Object.getOwnPropertyDescriptor(Object.getPrototypeOf(navigator.userAgentData), 'brands').get),
                getHighEntropyValues: nativeSource(navigator.userAgentData.getHighEntropyValues),
                toJSON: nativeSource(navigator.userAgentData.toJSON),
              },
            }
          : null,
        highEntropy,
        acceptLanguageHeader: null,
        patchedGetterSources,
      };
    });

    const echo = await page.evaluate(async () => {
      const response = await fetch('/echo');
      return response.json();
    });

    assert.equal(report.webdriver, false);
    assert.equal(report.ownNavigatorProperties.includes('webdriver'), false, 'no own webdriver on the instance');
    assert.deepEqual(report.webdriverDescriptor, { enumerable: true, configurable: true, hasGet: true });

    // User agent + header + UA-CH describe one browser build.
    assert.equal(report.userAgent, ctx.userAgent);
    assert.doesNotMatch(report.userAgent, /headless/i);
    assert.equal(report.appVersion, ctx.userAgent.replace(/^Mozilla\//, ''));
    assert.equal(echo.userAgent, report.userAgent, 'the HTTP User-Agent header matches navigator.userAgent');
    assert.match(String(echo.acceptLanguage), /^en-US/);
    assert.equal(report.platform, 'Win32');
    assert.deepEqual(report.languages, [...ctx.languages]);
    assert.equal(report.languagesFrozen, true);
    assert.equal(report.languagesIdentityStable, true);
    assert.equal(report.language, ctx.locale);
    assert.equal(report.hardwareConcurrency, 8);
    assert.equal(report.deviceMemory, 8);

    assert.ok(report.userAgentData, 'navigator.userAgentData is exposed on a secure origin');
    assert.equal(report.userAgentData.platform, 'Windows');
    assert.equal(report.userAgentData.mobile, false);
    assert.equal(report.userAgentData.tag, '[object NavigatorUAData]');
    assert.deepEqual(report.userAgentData.json, {
      brands: report.userAgentData.brands,
      mobile: false,
      platform: 'Windows',
    });

    const major = /Chrome\/(\d+)\./.exec(ctx.userAgent)[1];
    const grease = report.userAgentData.brands.filter((entry) => /not[\s\W_]*a?[\s\W_]*brand/i.test(entry.brand));
    const branded = report.userAgentData.brands.filter((entry) => !/not[\s\W_]*a?[\s\W_]*brand/i.test(entry.brand));
    assert.equal(grease.length, 1, 'one GREASE "Not Brand" entry');
    assert.deepEqual(branded.map((entry) => entry.brand).sort(), ['Chromium', 'Google Chrome']);
    for (const entry of branded) assert.equal(entry.version, major);

    assert.equal(report.highEntropy.mobile, false);
    assert.equal(report.highEntropy.platform, 'Windows');
    assert.equal(report.highEntropy.architecture, 'x86');
    assert.equal(report.highEntropy.bitness, '64');
    assert.equal(report.highEntropy.wow64, false);
    assert.equal(report.highEntropy.model, '');
    assert.match(report.highEntropy.platformVersion, /^\d+\.\d+\.\d+$/);
    assert.equal(report.highEntropy.uaFullVersion, /Chrome\/([\d.]+)/.exec(ctx.userAgent)[1]);
    assert.equal(
      report.highEntropy.fullVersionList.find((entry) => entry.brand === 'Google Chrome').version,
      report.highEntropy.uaFullVersion,
    );

    // Every patched accessor must look native to a source-reading detector.
    for (const [name, source] of Object.entries(report.patchedGetterSources)) {
      assert.ok(source, `${name} must be an accessor on Navigator.prototype`);
      assert.match(source, /\[native code\]/, `getter for ${name} must report native code (got ${source})`);
    }
    for (const source of Object.values(report.userAgentData.sources)) {
      assert.match(source, /\[native code\]/);
    }

    assertNoExternalRequests(tripwire);
  });
});

// -------------------------------------------------------------------------------------------------
// plugins / mimeTypes
// -------------------------------------------------------------------------------------------------

test('navigator.plugins and navigator.mimeTypes reproduce the desktop Chrome PDF table', { timeout: 120000 }, async () => {
  await withStealthBrowser({ modules: [BASE_LABEL], seed: 'plugins-seed' }, async ({ page, tripwire }) => {
    await openFixture(page);

    const report = await page.evaluate(() => {
      const plugins = navigator.plugins;
      const mimeTypes = navigator.mimeTypes;
      const first = plugins[0];
      const pluginDescriptors = (target) => {
        const numeric = Object.getOwnPropertyDescriptor(target, '0');
        return {
          numeric: numeric ? { enumerable: numeric.enumerable, writable: numeric.writable, configurable: numeric.configurable } : null,
        };
      };
      return {
        pluginCount: plugins.length,
        pluginNames: Array.from(plugins).map((plugin) => plugin.name),
        pluginDetails: Array.from(plugins).map((plugin) => ({
          name: plugin.name,
          filename: plugin.filename,
          description: plugin.description,
          length: plugin.length,
          ownNames: Object.getOwnPropertyNames(plugin),
          protoConstructor: Object.getPrototypeOf(plugin).constructor.name,
          protoNames: Object.getOwnPropertyNames(Object.getPrototypeOf(plugin)),
          tag: Object.prototype.toString.call(plugin),
          mimeTypes: Array.from(plugin).map((mime) => ({
            type: mime.type,
            suffixes: mime.suffixes,
            description: mime.description,
            enabledPluginName: mime.enabledPlugin && mime.enabledPlugin.name,
            enabledPluginIsOwner: mime.enabledPlugin === plugin,
          })),
        })),
        arrayOwnNames: Object.getOwnPropertyNames(plugins),
        arrayProtoNames: Object.getOwnPropertyNames(Object.getPrototypeOf(plugins)),
        arrayProtoConstructor: Object.getPrototypeOf(plugins).constructor.name,
        arrayTag: Object.prototype.toString.call(plugins),
        arrayIsArray: Array.isArray(plugins),
        numericDescriptor: pluginDescriptors(plugins).numeric,
        namedDescriptor: (() => {
          const descriptor = Object.getOwnPropertyDescriptor(plugins, 'PDF Viewer');
          return descriptor ? { enumerable: descriptor.enumerable, writable: descriptor.writable, configurable: descriptor.configurable } : null;
        })(),
        lengthOwnDescriptor: Object.getOwnPropertyDescriptor(plugins, 'length') !== undefined,
        pluginIndexDescriptor: pluginDescriptors(first).numeric,
        pluginNamedDescriptor: (() => {
          const descriptor = Object.getOwnPropertyDescriptor(first, 'application/pdf');
          return descriptor ? { enumerable: descriptor.enumerable, writable: descriptor.writable, configurable: descriptor.configurable } : null;
        })(),
        identityStable: plugins === navigator.plugins,
        itemZero: plugins.item(0) === first,
        itemOutOfRange: plugins.item(99),
        namedItem: plugins.namedItem('PDF Viewer') === first,
        namedItemMissing: plugins.namedItem('not a plugin'),
        namedItemNumericString: plugins.namedItem('4'),
        bracketNumericString: plugins['4'] === plugins[4],
        bracketName: plugins['PDF Viewer'] === first,
        itemNumericString: plugins.item('4') === plugins[4],
        namedItemMimeType: plugins.namedItem('application/pdf'),
        pluginNamedItem: (() => {
          const lookup = first.namedItem('application/pdf');
          return {
            type: lookup && lookup.type,
            sameAsIndexed: lookup === first[0],
            enabledPluginIsOwner: lookup && lookup.enabledPlugin === first,
            numericName: first.namedItem(0),
            missing: first.namedItem('not-a-mime'),
          };
        })(),
        refreshType: typeof plugins.refresh,
        iterationCount: Array.from(plugins).length,
        mimeTypeCount: mimeTypes.length,
        mimeTypes: Array.from(mimeTypes).map((mime) => ({
          type: mime.type,
          suffixes: mime.suffixes,
          description: mime.description,
          enabledPluginName: mime.enabledPlugin && mime.enabledPlugin.name,
          ownNames: Object.getOwnPropertyNames(mime),
        })),
        mimeArrayTag: Object.prototype.toString.call(mimeTypes),
        mimeArrayProtoConstructor: Object.getPrototypeOf(mimeTypes).constructor.name,
        mimeArrayProtoNames: Object.getOwnPropertyNames(Object.getPrototypeOf(mimeTypes)),
        mimeItemTag: Object.prototype.toString.call(mimeTypes[0]),
        mimeItemProtoConstructor: Object.getPrototypeOf(mimeTypes[0]).constructor.name,
        mimeNamedItem: mimeTypes.namedItem('application/pdf') === mimeTypes[0],
        mimeNamedItemNumeric: mimeTypes.namedItem('1'),
        mimeItemOutOfRange: mimeTypes.item(7),
        pdfViewerEnabled: navigator.pdfViewerEnabled,
        ctorSources: Array.from(plugins).slice(0, 1).map((plugin) => ({
          item: Function.prototype.toString.call(Object.getPrototypeOf(plugins).item),
          getter: Function.prototype.toString.call(Object.getOwnPropertyDescriptor(Object.getPrototypeOf(plugin), 'name').get),
        })),
      };
    });

    assert.equal(report.pluginCount, 5, 'a desktop Chrome exposes exactly five PDF plugins');
    assert.deepEqual(report.pluginNames, PLUGIN_TABLE.map((entry) => entry.name));
    assert.equal(report.arrayTag, '[object PluginArray]');
    assert.equal(report.arrayProtoConstructor, 'PluginArray');
    assert.deepEqual(report.arrayProtoNames, ['length', 'item', 'namedItem', 'refresh', 'constructor']);
    assert.equal(report.arrayIsArray, false, 'PluginArray is array-like, not an Array');
    assert.equal(report.lengthOwnDescriptor, false, 'length lives on the prototype, like the engine');
    assert.deepEqual(report.numericDescriptor, { enumerable: true, writable: false, configurable: true });
    assert.deepEqual(report.namedDescriptor, { enumerable: false, writable: false, configurable: true });
    assert.equal(report.identityStable, true);
    assert.equal(report.itemZero, true);
    assert.equal(report.itemOutOfRange, null);
    assert.equal(report.namedItem, true);
    assert.equal(report.namedItemMissing, null);
    // Verified on real Chrome 158: namedItem resolves *names* only; numeric access goes through the
    // index getter, and `item()` accepts a numeric string.
    assert.equal(report.namedItemNumericString, null);
    assert.equal(report.bracketNumericString, true);
    assert.equal(report.bracketName, true);
    assert.equal(report.itemNumericString, true);
    assert.equal(report.namedItemMimeType, null, 'a plugin array is keyed by plugin name, not mime type');
    assert.equal(report.pluginNamedItem.type, 'application/pdf');
    assert.equal(
      report.pluginNamedItem.sameAsIndexed,
      false,
      'real Chrome returns a fresh lookup result from Plugin.namedItem, not the indexed instance',
    );
    assert.equal(report.pluginNamedItem.enabledPluginIsOwner, true);
    assert.equal(report.pluginNamedItem.numericName, null);
    assert.equal(report.pluginNamedItem.missing, null);
    assert.equal(report.refreshType, 'function');
    assert.equal(report.iterationCount, 5);
    assert.equal(report.pdfViewerEnabled, true);

    for (const [index, plugin] of report.pluginDetails.entries()) {
      const expected = PLUGIN_TABLE[index];
      assert.equal(plugin.name, expected.name);
      assert.equal(plugin.filename, expected.filename);
      assert.equal(plugin.description, expected.description);
      assert.equal(plugin.length, 2);
      assert.deepEqual(plugin.ownNames, ['0', '1', 'application/pdf', 'text/pdf']);
      assert.equal(plugin.protoConstructor, 'Plugin');
      assert.deepEqual(plugin.protoNames, ['name', 'filename', 'description', 'length', 'item', 'namedItem', 'constructor']);
      assert.equal(plugin.tag, '[object Plugin]');
      assert.deepEqual(plugin.mimeTypes.map((mime) => mime.type), ['application/pdf', 'text/pdf']);
      for (const mime of plugin.mimeTypes) {
        assert.equal(mime.suffixes, 'pdf');
        assert.equal(mime.description, 'Portable Document Format');
        assert.equal(mime.enabledPluginName, expected.name);
        assert.equal(mime.enabledPluginIsOwner, true);
      }
    }
    assert.deepEqual(report.pluginIndexDescriptor, { enumerable: true, writable: false, configurable: true });
    assert.deepEqual(report.pluginNamedDescriptor, { enumerable: false, writable: false, configurable: true });

    assert.equal(report.mimeTypeCount, 2);
    assert.deepEqual(report.mimeTypes.map((mime) => mime.type), ['application/pdf', 'text/pdf']);
    for (const mime of report.mimeTypes) {
      assert.equal(mime.suffixes, 'pdf');
      assert.equal(mime.description, 'Portable Document Format');
      assert.equal(mime.enabledPluginName, 'PDF Viewer', 'both register mime types belong to the first plugin');
      assert.deepEqual(mime.ownNames, [], 'a MimeType instance has no own properties');
    }
    assert.equal(report.mimeArrayTag, '[object MimeTypeArray]');
    assert.equal(report.mimeArrayProtoConstructor, 'MimeTypeArray');
    assert.deepEqual(report.mimeArrayProtoNames, ['length', 'item', 'namedItem', 'constructor']);
    assert.equal(report.mimeItemTag, '[object MimeType]');
    assert.equal(report.mimeItemProtoConstructor, 'MimeType');
    assert.equal(report.mimeNamedItem, true);
    assert.equal(report.mimeNamedItemNumeric, null);
    assert.equal(report.mimeItemOutOfRange, null);

    assert.match(report.ctorSources[0].item, /\[native code\]/);
    assert.match(report.ctorSources[0].getter, /\[native code\]/);

    assertNoExternalRequests(tripwire);
  });
});

// -------------------------------------------------------------------------------------------------
// window.chrome
// -------------------------------------------------------------------------------------------------

test('window.chrome exposes runtime, loadTimes and csi that behave like Chrome', { timeout: 120000 }, async () => {
  await withStealthBrowser({ modules: [BASE_LABEL], seed: 'chrome-seed' }, async ({ page, tripwire }) => {
    await openFixture(page);

    const report = await page.evaluate(async () => {
      const chrome = window.chrome;
      const source = (value) => Function.prototype.toString.call(value);
      const sendMessageCallback = await new Promise((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            resolve({ kind: 'timeout' });
          }
        }, 5000);
        try {
          const returned = chrome.runtime.sendMessage({ probe: 1 }, (response) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({
              kind: 'callback',
              response: response === undefined ? 'undefined' : JSON.stringify(response),
              lastErrorDuringCallback: chrome.runtime.lastError ? chrome.runtime.lastError.message : null,
            });
          });
          if (returned !== undefined) resolve({ kind: 'returned', type: typeof returned });
        } catch (error) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve({ kind: 'threw', message: String(error) });
          }
        }
      });
      const rejection = await chrome.runtime
        .sendMessage({ probe: 2 })
        .then(() => ({ kind: 'resolved' }))
        .catch((error) => ({ kind: 'rejected', message: String(error && error.message) }));
      const port = chrome.runtime.connect({ name: 'probe-port' });
      return {
        type: typeof chrome,
        enumerableKeys: Object.keys(chrome),
        ownNames: Object.getOwnPropertyNames(chrome),
        runtimeDescriptor: (() => {
          const descriptor = Object.getOwnPropertyDescriptor(chrome, 'runtime');
          return descriptor ? { enumerable: descriptor.enumerable, writable: descriptor.writable, configurable: descriptor.configurable } : null;
        })(),
        runtime: {
          type: typeof chrome.runtime,
          id: String(chrome.runtime.id),
          lastError: String(chrome.runtime.lastError),
          connectType: typeof chrome.runtime.connect,
          sendMessageType: typeof chrome.runtime.sendMessage,
          getManifest: chrome.runtime.getManifest(),
          getManifestType: typeof chrome.runtime.getManifest(),
        },
        sendMessageCallback: await sendMessageCallback,
        lastErrorAfterSend: String(chrome.runtime.lastError),
        sendMessagePromise: rejection,
        port: {
          type: typeof port,
          name: port.name,
          postMessage: typeof port.postMessage,
          disconnect: typeof port.disconnect,
        },
        loadTimes: chrome.loadTimes(),
        csi: chrome.csi(),
        app: {
          type: typeof chrome.app,
          keys: Object.keys(chrome.app),
          isInstalled: chrome.app.isInstalled,
          installStateKeys: Object.keys(chrome.app.InstallState),
          runningStateKeys: Object.keys(chrome.app.RunningState),
        },
        sources: {
          loadTimes: source(chrome.loadTimes),
          csi: source(chrome.csi),
          connect: source(chrome.runtime.connect),
          sendMessage: source(chrome.runtime.sendMessage),
          getManifest: source(chrome.runtime.getManifest),
          appIsInstalled: source(chrome.app.getIsInstalled),
        },
      };
    });

    assert.equal(report.type, 'object');
    assert.deepEqual(report.enumerableKeys, ['loadTimes', 'csi', 'app'], 'current Chrome lists only these three');
    assert.ok(report.ownNames.includes('runtime'), 'runtime is reachable but hidden from Object.keys');
    assert.deepEqual(report.runtimeDescriptor, { enumerable: false, writable: true, configurable: true });

    assert.equal(report.runtime.type, 'object');
    assert.equal(report.runtime.id, 'undefined', 'a page has no extension id');
    assert.equal(report.runtime.lastError, 'undefined');
    assert.equal(report.runtime.connectType, 'function');
    assert.equal(report.runtime.sendMessageType, 'function');
    assert.deepEqual(report.runtime.getManifest, {});
    assert.equal(report.runtime.getManifestType, 'object');

    assert.equal(report.sendMessageCallback.kind, 'callback', 'sendMessage invokes its callback');
    assert.equal(report.sendMessageCallback.response, 'undefined');
    assert.match(String(report.sendMessageCallback.lastErrorDuringCallback), /Could not establish connection/);
    assert.equal(report.lastErrorAfterSend, 'undefined', 'runtime.lastError is cleared once the callback returns');
    assert.equal(report.sendMessagePromise.kind, 'rejected');
    assert.match(String(report.sendMessagePromise.message), /Could not establish connection/);

    assert.equal(report.port.type, 'object');
    assert.equal(report.port.name, 'probe-port');
    assert.equal(report.port.postMessage, 'function');
    assert.equal(report.port.disconnect, 'function');

    assert.deepEqual(Object.keys(report.loadTimes), [
      'requestTime',
      'startLoadTime',
      'commitLoadTime',
      'finishDocumentLoadTime',
      'finishLoadTime',
      'firstPaintTime',
      'firstPaintAfterLoadTime',
      'navigationType',
      'wasFetchedViaSpdy',
      'wasNpnNegotiated',
      'npnNegotiatedProtocol',
      'wasAlternateProtocolAvailable',
      'connectionInfo',
    ]);
    assert.equal(report.loadTimes.navigationType, 'Other');
    assert.equal(typeof report.loadTimes.requestTime, 'number');
    assert.deepEqual(Object.keys(report.csi), ['startE', 'onloadT', 'pageT', 'tran']);
    assert.equal(typeof report.csi.startE, 'number');
    assert.equal(typeof report.csi.onloadT, 'number');
    assert.equal(typeof report.csi.pageT, 'number');
    assert.equal(report.csi.tran, 15);
    assert.ok(report.csi.startE > 0);

    assert.equal(report.app.type, 'object');
    assert.deepEqual(report.app.keys.sort(), [
      'InstallState',
      'RunningState',
      'getDetails',
      'getIsInstalled',
      'installState',
      'isInstalled',
      'runningState',
    ]);
    assert.equal(report.app.isInstalled, false);
    assert.deepEqual(report.app.installStateKeys.sort(), ['DISABLED', 'INSTALLED', 'NOT_INSTALLED']);
    assert.deepEqual(report.app.runningStateKeys.sort(), ['CANNOT_RUN', 'READY_TO_RUN', 'RUNNING']);

    for (const [name, source] of Object.entries(report.sources)) {
      assert.match(source, /\[native code\]/, `chrome.${name} must report native code (got ${source})`);
    }

    assertNoExternalRequests(tripwire);
  });
});

// -------------------------------------------------------------------------------------------------
// permissions + notification
// -------------------------------------------------------------------------------------------------

test('permissions.query states are stable, coherent with Notification.permission and native-looking', { timeout: 120000 }, async () => {
  // Every permission name the module claims to normalise; the page probes the whole table.
  const permissionNames = Object.keys(DEFAULT_PERMISSION_STATES);
  // Names that must resolve on this engine (the rest may legitimately be unsupported: Chromium
  // rejects `query` for a permission it does not implement, exactly like real Chrome does).
  const required = [
    'notifications',
    'geolocation',
    'camera',
    'microphone',
    'midi',
    'background-sync',
    'clipboard-read',
    'clipboard-write',
    'persistent-storage',
  ];

  await withStealthBrowser({ modules: [BASE_LABEL], seed: 'permissions-seed' }, async ({ page, tripwire }) => {
    await openFixture(page);

    const report = await page.evaluate(async (names) => {
      const entries = {};
      for (const name of names) {
        try {
          const first = await navigator.permissions.query({ name });
          const second = await navigator.permissions.query({ name });
          entries[name] = {
            state: first.state,
            stable: first.state === second.state,
            tag: Object.prototype.toString.call(first),
            ownNames: Object.getOwnPropertyNames(first),
            prototypeNames: Object.getOwnPropertyNames(Object.getPrototypeOf(first)),
            hasState: 'state' in first,
            declarationName: first.name,
            onchangeType: typeof first.onchange,
            stateIsOwnProperty: Object.prototype.hasOwnProperty.call(first, 'state'),
          };
        } catch (error) {
          entries[name] = { error: `${error && error.name}: ${String(error && error.message).slice(0, 70)}` };
        }
      }
      // A string descriptor is rejected by Chromium (verified on real Chrome 158); the wrapper must
      // pass that rejection through untouched instead of inventing a status.
      let stringStyle;
      try {
        await navigator.permissions.query('notifications');
        stringStyle = 'resolved';
      } catch (error) {
        stringStyle = String(error && error.name) + ': ' + String(error && error.message).slice(0, 60);
      }
      let unknown;
      try {
        await navigator.permissions.query({ name: 'definitely-not-a-permission' });
        unknown = 'resolved';
      } catch (error) {
        unknown = String(error && error.name) + ': ' + String(error && error.message).slice(0, 60);
      }
      let notAnArray;
      try {
        await navigator.userAgentData.getHighEntropyValues('platformVersion');
        notAnArray = 'resolved';
      } catch (error) {
        notAnArray = String(error && error.name);
      }
      return {
        entries,
        stringStyle,
        unknown,
        notAnArray,
        notificationPermission: Notification.permission,
        requestPermission: await Notification.requestPermission(),
        querySource: Function.prototype.toString.call(navigator.permissions.query),
        permissionsPrototypeNames: Object.getOwnPropertyNames(Object.getPrototypeOf(navigator.permissions)),
      };
    }, permissionNames);

    // Acceptance: notifications/geolocation are prompt-or-denied and never contradictory.
    for (const name of ['notifications', 'geolocation']) {
      assert.match(String(report.entries[name].state), /^(prompt|denied)$/, `${name} must be prompt or denied`);
      assert.equal(report.entries[name].state, DEFAULT_PERMISSION_STATES[name]);
    }
    for (const name of required) {
      const entry = report.entries[name];
      assert.ok(entry && !entry.error, `${name} must resolve (got ${entry && entry.error})`);
      assert.equal(entry.state, DEFAULT_PERMISSION_STATES[name], `${name} must follow the fresh-profile table`);
    }
    for (const [name, entry] of Object.entries(report.entries)) {
      if (entry.error) {
        // Only engine-unsupported permissions may reject; they must not silently answer a fake state.
        assert.match(String(entry.error), /^(TypeError|NotSupportedError)/, `${name} rejection must be a native error`);
        continue;
      }
      assert.equal(entry.state, DEFAULT_PERMISSION_STATES[name], `${name} must follow the fresh-profile table`);
      assert.equal(entry.stable, true, `${name} state must be stable across calls`);
      assert.equal(entry.tag, '[object PermissionStatus]');
      assert.deepEqual(entry.ownNames, [], `${name} status must not leak own properties`);
      assert.deepEqual(entry.prototypeNames, ['name', 'state', 'onchange', 'constructor']);
      assert.equal(entry.hasState, true);
      // Chromium reports its own internal name (`camera` -> `video_capture`, `persistent-storage` ->
      // `durable_storage`, verified on real Chrome 158), so only the identity names are compared.
      assert.equal(typeof entry.declarationName, 'string');
      assert.ok(entry.declarationName.length > 0);
      if (['notifications', 'geolocation', 'midi'].includes(name)) {
        assert.equal(entry.declarationName, name);
      }
      assert.equal(entry.onchangeType, 'object');
      assert.equal(entry.stateIsOwnProperty, false, 'state stays on the prototype, as the engine has it');
    }
    assert.match(String(report.stringStyle), /^TypeError/, 'a string descriptor rejects exactly like Chrome');
    assert.match(String(report.unknown), /^TypeError/, 'an unknown permission still rejects like Chrome');
    assert.equal(report.notAnArray, 'TypeError', 'getHighEntropyValues validates its hint list');

    // Notification consistency: prompt <-> 'default', granted <-> 'granted', denied <-> 'denied'.
    const expectedNotification = DEFAULT_PERMISSION_STATES.notifications === 'prompt'
      ? 'default'
      : DEFAULT_PERMISSION_STATES.notifications;
    assert.equal(report.notificationPermission, expectedNotification);
    assert.equal(report.requestPermission, expectedNotification);

    assert.match(report.querySource, /\[native code\]/);
    assert.deepEqual(report.permissionsPrototypeNames, ['query', 'constructor']);

    assertNoExternalRequests(tripwire);
  });
});

// -------------------------------------------------------------------------------------------------
// automation globals
// -------------------------------------------------------------------------------------------------

test('automation globals planted before base are scrubbed from window, document and navigator', { timeout: 120000 }, async () => {
  const debrisModule = registerDebrisModule();
  try {
    await withStealthBrowser({ modules: [debrisModule, BASE_LABEL], seed: 'scrub-seed' }, async ({ page, tripwire }) => {
      await openFixture(page);
      // The debris listener plants the attribute during DOMContentLoaded, after base's capture-phase
      // pass has already run, so the MutationObserver removes it a microtask later. Wait for that
      // callback instead of racing it.
      await page.waitForFunction(
        () => document.documentElement.getAttribute('webdriver') === null,
        undefined,
        { timeout: 5000 },
      );
      const report = await page.evaluate(() => {
        const matches = (target) => {
          let names = [];
          try {
            names = Object.getOwnPropertyNames(target);
          } catch (error) {
            return ['<unreadable>'];
          }
          return names.filter((name) => /cdc_|__pw_|__playwright|__nightmare/i.test(name));
        };
        return {
          windowOwn: matches(window),
          windowEnumerable: Object.keys(window).filter((name) => /cdc_|__pw_|__playwright|__nightmare/i.test(name)),
          documentOwn: matches(document),
          navigatorOwn: matches(navigator),
          htmlWebdriverAttribute: document.documentElement.getAttribute('webdriver'),
          leftoverValues: {
            cdc: window.cdc_adoQpoasnfa76pfcZLmcfl_Array,
            playwright: window.__playwright,
            pwInit: window.__pwInitScripts,
            nightmare: window.__nightmare,
            driverEvaluate: window.__driver_evaluate,
            selenium: window._selenium,
            documentCdc: document.$cdc_asdjflasutopfhvcZLmcfl_,
            documentPlaywright: document.__playwright_probe,
          },
          appliedLabels: window.__fbStealth.appliedLabels(),
          kernelErrors: window.__fbStealth.errors.map((entry) => `${entry.label}: ${entry.message}`),
        };
      });
      assert.ok(
        report.appliedLabels.includes(debrisModule),
        'the debris module ran before base, so the globals really existed',
      );
      assert.deepEqual(report.windowOwn, [], 'no automation-named own property on window');
      assert.deepEqual(report.windowEnumerable, []);
      assert.deepEqual(report.documentOwn, []);
      assert.deepEqual(report.navigatorOwn, []);
      assert.equal(report.htmlWebdriverAttribute, null, 'the <html webdriver> attribute is removed');
      for (const [name, value] of Object.entries(report.leftoverValues)) {
        assert.equal(value, undefined, `${name} must be gone`);
      }
      assert.deepEqual(report.kernelErrors, []);
      assert.ok(report.appliedLabels.includes(BASE_LABEL));

      assertNoExternalRequests(tripwire);
    });
  } finally {
    unregisterStealthModule(debrisModule);
    const index = TEMPORARY_MODULES.indexOf(debrisModule);
    if (index >= 0) TEMPORARY_MODULES.splice(index, 1);
  }
});

test('an automation attribute baked into the served markup is removed before the page settles', { timeout: 120000 }, async () => {
  await withStealthBrowser({ modules: [BASE_LABEL], seed: 'preloaded-attribute-seed' }, async ({ page, tripwire }) => {
    assert.ok(fixture, 'the fixture server must be running');
    await page.goto(`${fixture.origin}/preloaded`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => document.documentElement.getAttribute('webdriver') === null,
      undefined,
      { timeout: 5000 },
    );
    const attributes = await page.evaluate(() => ({
      webdriver: document.documentElement.getAttribute('webdriver'),
      cdc: document.documentElement.getAttribute('cdc'),
      lang: document.documentElement.getAttribute('lang'),
      appliedLabels: window.__fbStealth.appliedLabels(),
      kernelErrors: window.__fbStealth.errors.map((entry) => `${entry.label}: ${entry.message}`),
    }));
    assert.equal(attributes.webdriver, null);
    assert.equal(attributes.cdc, null);
    assert.equal(attributes.lang, 'en', 'unrelated attributes are left alone');
    assert.deepEqual(attributes.appliedLabels, [BASE_LABEL]);
    assert.deepEqual(attributes.kernelErrors, []);
    assertNoExternalRequests(tripwire);
  });
});

// -------------------------------------------------------------------------------------------------
// idempotency
// -------------------------------------------------------------------------------------------------
test('applying the base script a second time patches nothing twice', { timeout: 120000 }, async () => {
  await withStealthBrowser({ modules: [BASE_LABEL], seed: 'idempotent-seed' }, async ({ page, script, tripwire }) => {
    await openFixture(page);
    const before = await page.evaluate(() => {
      window.__probeRefs = {
        permissionsQuery: navigator.permissions.query,
        plugins: navigator.plugins,
        mimeTypes: navigator.mimeTypes,
        webdriver: navigator.webdriver,
        query: navigator.permissions.query.toString(),
      };
      return {
        appliedCount: window.__fbStealth.appliedCount(),
        labels: window.__fbStealth.appliedLabels(),
        pluginNames: Array.from(navigator.plugins).map((plugin) => plugin.name),
      };
    });

    // Re-run the whole composed script exactly as a second addInitScript injection would.
    await page.evaluate((source) => {
      // eslint-disable-next-line no-eval
      (0, eval)(source);
    }, script);

    const after = await page.evaluate(() => ({
      appliedCount: window.__fbStealth.appliedCount(),
      labels: window.__fbStealth.appliedLabels(),
      baseCount: window.__fbStealth.appliedLabels().filter((label) => label === 'base').length,
      sameQuery: window.__probeRefs.permissionsQuery === navigator.permissions.query,
      samePlugins: window.__probeRefs.plugins === navigator.plugins,
      sameMimeTypes: window.__probeRefs.mimeTypes === navigator.mimeTypes,
      webdriver: navigator.webdriver,
      pluginCount: navigator.plugins.length,
      pluginNames: Array.from(navigator.plugins).map((plugin) => plugin.name),
      querySource: Function.prototype.toString.call(navigator.permissions.query),
      kernelErrors: window.__fbStealth.errors.map((entry) => `${entry.label}: ${entry.message}`),
    }));

    assert.equal(before.appliedCount, 1);
    assert.deepEqual(before.labels, [BASE_LABEL]);
    assert.equal(after.baseCount, 1, 'base is applied exactly once');
    assert.equal(after.appliedCount, 1, 'a second injection applies no module');
    assert.equal(after.sameQuery, true, 'permissions.query is not wrapped twice');
    assert.equal(after.samePlugins, true, 'the plugin array is not rebuilt');
    assert.equal(after.sameMimeTypes, true);
    assert.equal(after.webdriver, false);
    assert.equal(after.pluginCount, 5);
    assert.deepEqual(after.pluginNames, before.pluginNames);
    assert.match(after.querySource, /\[native code\]/);
    assert.deepEqual(after.kernelErrors, []);

    assertNoExternalRequests(tripwire);
  });
});

// -------------------------------------------------------------------------------------------------
// second profile
// -------------------------------------------------------------------------------------------------

test('a second profile reports its own hardwareConcurrency (12) with a coherent rest', { timeout: 120000 }, async () => {
  await withStealthBrowser({ modules: [BASE_LABEL], seed: 'profile-two-seed', hardwareConcurrency: 12 }, async ({ page, ctx, tripwire }) => {
    await openFixture(page);
    const report = await page.evaluate(() => ({
      hardwareConcurrency: navigator.hardwareConcurrency,
      deviceMemory: navigator.deviceMemory,
      platform: navigator.platform,
      webdriver: navigator.webdriver,
      pluginCount: navigator.plugins.length,
      brands: navigator.userAgentData.brands.map((entry) => `${entry.brand}/${entry.version}`),
      major: /Chrome\/(\d+)\./.exec(navigator.userAgent)[1],
    }));

    assert.equal(ctx.hardwareConcurrency, 12);
    assert.equal(report.hardwareConcurrency, 12);
    assert.equal(report.deviceMemory, 8);
    assert.equal(report.platform, 'Win32');
    assert.equal(report.webdriver, false);
    assert.equal(report.pluginCount, 5);
    for (const entry of report.brands) {
      if (/not[\s\W_]*a?[\s\W_]*brand/i.test(entry)) continue;
      assert.equal(entry.split('/')[1], report.major);
    }

    assertNoExternalRequests(tripwire);
  });
});

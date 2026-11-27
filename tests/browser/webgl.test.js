/**
 * Real-browser acceptance test for WebGL masking (contract C2, order 30).
 *
 * Everything here runs against a local headless Chromium through the shared stealth harness
 * (`tests/helpers/stealth-browser.js`), whose tripwire ABORTS and records every non-loopback
 * request. Only `about:blank` is loaded, so **no facebook.com traffic happens** and each test
 * asserts the tripwire is clean.
 *
 * What is proven (mission E5c):
 *   - both `WebGLRenderingContext` and `WebGL2RenderingContext` are masked, for all three GPU
 *     profiles (nvidia / intel / apple), on VENDOR/RENDERER/VERSION/SHADING_LANGUAGE_VERSION and on
 *     the `WEBGL_debug_renderer_info` pair;
 *   - the values are stable across repeated reads, and the renderer variant is stable across two
 *     separate browser launches of the same session seed;
 *   - a 30+ pname scan (including 0x1F00/0x1F01/0x9245/0x9246) plus every supported extension name
 *     plus every extension-object value contains no `Google|SwiftShader|llvmpipe|ANGLE (Google|Mesa`
 *     match — with the debug extension deliberately ENABLED first, because native Chromium answers
 *     `null` for the unmasked pair until then and a disabled scan would pass vacuously;
 *   - the masked debug-info object advertises `UNMASKED_VENDOR_WEBGL: 37445` /
 *     `UNMASKED_RENDERER_WEBGL: 37446`, keeps the browser's WebIDL object shape, and is the same
 *     object for repeat, lowercase and coerced-name lookups (Blink's `getExtension` is
 *     case-insensitive — measured on chromium-1255);
 *   - WebIDL argument coercion cannot leak the real string: `getParameter('37446')` and
 *     `getParameter(37446.9)` are masked, `-1`/`null` stay `null`, and a BigInt throws `TypeError`
 *     exactly like the native method;
 *   - `getParameter`/`getExtension` still report native source, keep their brand check (a WebGL2
 *     receiver through the WebGL1 method throws `TypeError`), and a second injection of the same
 *     composed script leaves exactly one `webgl` application;
 *   - an iframe (other-realm) WebGL context driven through the parent realm's patched methods is
 *     still masked — `instanceof` fails across realms, so this proves the native brand probe, and a
 *     non-context receiver still throws the browser's own `TypeError`;
 *   - other extensions pass through untouched (`EXT_texture_filter_anisotropic` keeps its constants,
 *     an unknown name stays `null`);
 *   - `webglMask: false` disables the module, proving the masking (and therefore the leak scan) is
 *     doing real work rather than comparing browser output with itself.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';

import { registerStealthModule, unregisterStealthModule } from '../../src/stealth/manager.js';
import {
  WEBGL_CONSTANTS,
  WEBGL_FORBIDDEN_PATTERN,
  WEBGL_GPU_PROFILES,
  WEBGL_MASK_STRINGS,
  WEBGL_PROBE_PNAMES,
  buildWebglSource,
  webglModule,
} from '../../src/stealth/webgl.js';
import { assertNoExternalRequests, withStealthBrowser } from '../helpers/stealth-browser.js';

// The suite is registered explicitly: importing src/stealth/webgl.js has no registration side
// effect, and every session below restricts `ctx.modules` to this module so a module landing in
// parallel cannot influence the outcome.
registerStealthModule(webglModule, { replace: true });

after(() => {
  unregisterStealthModule(webglModule.name);
});

const PROFILES = ['nvidia', 'intel', 'apple'];

/** The literal measured on this host before masking; the scanner must catch it. */
const MEASURED_SWIFTSHADER_RENDERER =
  'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)';

/** `function getParameter() { [native code] }` — what the kernel's native-code helper installs. */
const NATIVE_GET_PARAMETER_SOURCE = 'function getParameter() { [native code] }';
const NATIVE_GET_EXTENSION_SOURCE = 'function getExtension() { [native code] }';

/**
 * Page-side collector. Self-contained (Playwright serializes it), so it takes everything it needs
 * as an argument.
 *
 * @param {{ pnames: Array<{name: string, pname: number}> }} argument
 * @returns {Promise<object>} one report per context version
 */
async function collectContexts(page) {
  return page.evaluate(({ pnames }) => {
    const serialize = (value) => {
      if (value === null) return 'null';
      if (typeof value === 'string') return value;
      if (typeof value === 'number' || typeof value === 'boolean') return String(value);
      if (typeof value === 'bigint') return String(value);
      if (value && typeof value.length === 'number') {
        try {
          return Array.prototype.join.call(value, ',');
        } catch {
          return String(value);
        }
      }
      return String(value);
    };
    const read = (gl, pname) => {
      try {
        return { ok: true, value: gl.getParameter(pname) };
      } catch (error) {
        return { ok: false, error: `${error.name}: ${error.message}` };
      }
    };
    const sample = (gl, pname) => {
      const result = read(gl, pname);
      return result.ok ? serialize(result.value) : `THREW ${result.error}`;
    };

    function inspect(type) {
      const report = { type, available: false };
      const canvas = document.createElement('canvas');
      canvas.width = 64;
      canvas.height = 64;
      const gl = canvas.getContext(type);
      report.available = !!gl;
      if (!gl) return report;

      // Enable the debug extension BEFORE sampling: native Chromium returns null for 0x9245/0x9246
      // until then, which would let an unmasked build pass a naive scan.
      const debugExtension = gl.getExtension('WEBGL_debug_renderer_info');
      report.debugExtensionPresent = !!debugExtension;

      report.samples = pnames.map((entry) => ({
        name: entry.name,
        pname: entry.pname,
        value: sample(gl, entry.pname),
      }));

      const C = {
        VENDOR: 0x1f00,
        RENDERER: 0x1f01,
        VERSION: 0x1f02,
        SHADING_LANGUAGE_VERSION: 0x8b8c,
        UNMASKED_VENDOR_WEBGL: 0x9245,
        UNMASKED_RENDERER_WEBGL: 0x9246,
      };
      report.vendor = sample(gl, C.VENDOR);
      report.renderer = sample(gl, C.RENDERER);
      report.version = sample(gl, C.VERSION);
      report.shadingLanguageVersion = sample(gl, C.SHADING_LANGUAGE_VERSION);
      report.unmaskedVendor = sample(gl, C.UNMASKED_VENDOR_WEBGL);
      report.unmaskedRenderer = sample(gl, C.UNMASKED_RENDERER_WEBGL);

      if (debugExtension) {
        report.viaExtensionConstants = {
          vendor: sample(gl, debugExtension.UNMASKED_VENDOR_WEBGL),
          renderer: sample(gl, debugExtension.UNMASKED_RENDERER_WEBGL),
        };
        report.debugExtension = {
          vendorConstant: debugExtension.UNMASKED_VENDOR_WEBGL,
          rendererConstant: debugExtension.UNMASKED_RENDERER_WEBGL,
          ownNames: Object.getOwnPropertyNames(debugExtension),
          keys: Object.keys(debugExtension),
          json: JSON.stringify(debugExtension),
          tag: Object.prototype.toString.call(debugExtension),
          protoNames: Object.getOwnPropertyNames(Object.getPrototypeOf(debugExtension)),
          sameOnRepeat: debugExtension === gl.getExtension('WEBGL_debug_renderer_info'),
          sameOnLowercase: debugExtension === gl.getExtension('webgl_debug_renderer_info'),
          sameOnCoercedName:
            debugExtension === gl.getExtension({ toString: () => 'WEBGL_debug_renderer_info' }),
        };
      }

      // Other extensions must keep behaving like the browser's own (pass-through, not replaced).
      const anisotropic = gl.getExtension('EXT_texture_filter_anisotropic');
      report.anisotropic = anisotropic
        ? {
            present: true,
            constant: anisotropic.MAX_TEXTURE_MAX_ANISOTROPY_EXT,
            protoNames: Object.getOwnPropertyNames(Object.getPrototypeOf(anisotropic)),
          }
        : { present: false };
      report.unknownExtensionIsNull = gl.getExtension('WEBGL_this_does_not_exist') === null;

      // Stability: three reads must be byte-identical.
      report.repeat = {
        vendor: [sample(gl, C.UNMASKED_VENDOR_WEBGL), sample(gl, C.UNMASKED_VENDOR_WEBGL), sample(gl, C.UNMASKED_VENDOR_WEBGL)],
        renderer: [sample(gl, C.UNMASKED_RENDERER_WEBGL), sample(gl, C.UNMASKED_RENDERER_WEBGL), sample(gl, C.UNMASKED_RENDERER_WEBGL)],
      };

      // WebIDL argument conversion must not create a second, unmasked code path.
      report.coercion = {
        string: sample(gl, '37446'),
        float: sample(gl, 37446.9),
        nullValue: sample(gl, null),
        negative: sample(gl, -1),
        bigint: (() => {
          try {
            gl.getParameter(37446n);
            return 'NO THROW';
          } catch (error) {
            return `THREW ${error.name}`;
          }
        })(),
      };

      const supported = gl.getSupportedExtensions();
      report.supportedExtensions = supported;
      const extensionValues = [];
      for (const name of supported) {
        const extension = gl.getExtension(name);
        if (!extension) continue;
        const seen = new Set();
        for (let target = extension; target && target !== Object.prototype; target = Object.getPrototypeOf(target)) {
          for (const key of Object.getOwnPropertyNames(target)) {
            if (key === 'constructor') continue;
            let value;
            try {
              value = extension[key];
            } catch {
              continue;
            }
            if (typeof value === 'function') continue; // native source text, driver-independent
            const text = serialize(value);
            if (!seen.has(text)) {
              seen.add(text);
              extensionValues.push(text);
            }
          }
        }
      }
      report.extensionObjectValues = extensionValues;

      const Ctor = type === 'webgl' ? WebGLRenderingContext : WebGL2RenderingContext;
      report.tostring = {
        getParameter: Ctor.prototype.getParameter.toString(),
        getExtension: Ctor.prototype.getExtension.toString(),
      };

      // Brand check: the WebGL1 method must keep rejecting a WebGL2 receiver (and vice versa).
      const otherGl = document.createElement('canvas').getContext(type === 'webgl' ? 'webgl2' : 'webgl');
      report.crossContextCall = 'SKIPPED';
      if (otherGl) {
        try {
          Ctor.prototype.getParameter.call(otherGl, C.UNMASKED_RENDERER_WEBGL);
          report.crossContextCall = 'NO THROW';
        } catch (error) {
          report.crossContextCall = `THREW ${error.name}`;
        }
      }

      report.applied = {
        count: window.__fbStealth.appliedCount(),
        labels: window.__fbStealth.appliedLabels(),
        errors: window.__fbStealth.errors.slice(),
      };
      return report;
    }

    return { webgl1: inspect('webgl'), webgl2: inspect('webgl2') };
  }, { pnames: WEBGL_PROBE_PNAMES.map(({ name, pname }) => ({ name, pname })) });
}

/** Text a detector would scan: every sampled parameter, every extension name and every extension value. */
function scanText(report) {
  const parts = report.samples.map((entry) => entry.value);
  if (report.viaExtensionConstants) {
    parts.push(report.viaExtensionConstants.vendor, report.viaExtensionConstants.renderer);
  }
  parts.push(...report.supportedExtensions);
  parts.push(...report.extensionObjectValues);
  return parts.join('\n');
}

/**
 * Open one stealth session restricted to the webgl module and collect the full report.
 *
 * @param {string} gpuProfile
 * @param {string} seed
 * @param {((session: object) => Promise<object>) | null} probe optional extra in-session work
 */
async function openProfileSession(gpuProfile, seed, probe = null) {
  return withStealthBrowser({ seed, gpuProfile, modules: ['webgl'] }, async ({ page, context, tripwire, script, ctx }) => {
    assert.deepEqual([...ctx.modules], ['webgl'], 'the session must run only the webgl module');
    await page.goto('about:blank');
    const contexts = await collectContexts(page);
    assertNoExternalRequests(tripwire);
    const extra = probe ? await probe({ page, context, script }) : null;
    assertNoExternalRequests(tripwire);
    return { gpuProfile, contexts, extra, script };
  });
}

function assertMaskedContext(report, gpuProfile, isWebgl2) {
  const profile = WEBGL_GPU_PROFILES[gpuProfile];
  const kind = isWebgl2 ? 'WebGL2' : 'WebGL1';
  const where = `${gpuProfile}/${kind}`;

  assert.equal(report.available, true, `${where}: a context must be available in headless chromium`);
  assert.equal(report.debugExtensionPresent, true, `${where}: WEBGL_debug_renderer_info must be listed`);

  // Generic strings.
  assert.equal(report.vendor, WEBGL_MASK_STRINGS.vendor, `${where}: VENDOR`);
  assert.equal(report.renderer, WEBGL_MASK_STRINGS.renderer, `${where}: RENDERER`);
  assert.equal(
    report.version,
    isWebgl2 ? WEBGL_MASK_STRINGS.versionWebgl2 : WEBGL_MASK_STRINGS.versionWebgl1,
    `${where}: VERSION`,
  );
  assert.ok(
    report.version.startsWith(isWebgl2 ? 'WebGL 2.0' : 'WebGL 1.0'),
    `${where}: VERSION must start with ${isWebgl2 ? 'WebGL 2.0' : 'WebGL 1.0'} (got ${JSON.stringify(report.version)})`,
  );
  assert.equal(
    report.shadingLanguageVersion,
    isWebgl2 ? WEBGL_MASK_STRINGS.shadingLanguageWebgl2 : WEBGL_MASK_STRINGS.shadingLanguageWebgl1,
    `${where}: SHADING_LANGUAGE_VERSION`,
  );

  // Unmasked pair: exact profile strings, on both the direct and the extension-constant path.
  assert.equal(report.unmaskedVendor, profile.vendor, `${where}: UNMASKED_VENDOR_WEBGL`);
  assert.ok(
    profile.renderers.includes(report.unmaskedRenderer),
    `${where}: UNMASKED_RENDERER_WEBGL must be one of ${profile.renderers.join(' | ')} (got ${JSON.stringify(report.unmaskedRenderer)})`,
  );
  assert.equal(report.viaExtensionConstants.vendor, profile.vendor, `${where}: ext.UNMASKED_VENDOR_WEBGL read`);
  assert.equal(report.viaExtensionConstants.renderer, report.unmaskedRenderer, `${where}: ext.UNMASKED_RENDERER_WEBGL read`);

  // Stable across repeated reads.
  assert.deepEqual(report.repeat.vendor, [profile.vendor, profile.vendor, profile.vendor], `${where}: stable vendor`);
  assert.deepEqual(
    report.repeat.renderer,
    [report.unmaskedRenderer, report.unmaskedRenderer, report.unmaskedRenderer],
    `${where}: stable renderer`,
  );

  // The debug-info object advertises the masked constants with the browser's WebIDL shape.
  assert.ok(report.debugExtension, `${where}: the masked debug extension object must be returned`);
  assert.equal(report.debugExtension.vendorConstant, WEBGL_CONSTANTS.UNMASKED_VENDOR_WEBGL, `${where}: ext vendor constant`);
  assert.equal(report.debugExtension.rendererConstant, WEBGL_CONSTANTS.UNMASKED_RENDERER_WEBGL, `${where}: ext renderer constant`);
  assert.deepEqual(report.debugExtension.ownNames, [], `${where}: constants live on the prototype, like the browser's`);
  assert.deepEqual(report.debugExtension.keys, [], `${where}: no enumerable own keys, like the browser's`);
  assert.equal(report.debugExtension.json, '{}', `${where}: JSON shape parity`);
  assert.equal(report.debugExtension.tag, '[object WebGLDebugRendererInfo]', `${where}: toStringTag parity`);
  assert.ok(report.debugExtension.protoNames.includes('UNMASKED_VENDOR_WEBGL'), `${where}: proto advertises the vendor constant`);
  assert.ok(report.debugExtension.protoNames.includes('UNMASKED_RENDERER_WEBGL'), `${where}: proto advertises the renderer constant`);
  assert.equal(report.debugExtension.sameOnRepeat, true, `${where}: one object per context`);
  assert.equal(report.debugExtension.sameOnLowercase, true, `${where}: lowercase lookup must hit the same object`);
  assert.equal(report.debugExtension.sameOnCoercedName, true, `${where}: coerced-name lookup must hit the same object`);

  // The leak scan covers 25+ pnames, every extension name and every extension-object value.
  const scan = scanText(report);
  assert.ok(report.samples.length >= 25, `${where}: the scan must sample at least 25 pnames`);
  for (const pname of [0x1f00, 0x1f01, 0x9245, 0x9246]) {
    assert.ok(report.samples.some((entry) => entry.pname === pname), `${where}: pname 0x${pname.toString(16)} must be sampled`);
  }
  assert.doesNotMatch(scan, WEBGL_FORBIDDEN_PATTERN, `${where}: the WebGL surface leaked a software/Google driver string`);
  for (const name of report.supportedExtensions) {
    assert.doesNotMatch(name, WEBGL_FORBIDDEN_PATTERN, `${where}: extension name ${JSON.stringify(name)} must be clean`);
  }
  assert.ok(report.supportedExtensions.includes('WEBGL_debug_renderer_info'), `${where}: the debug extension stays listed`);

  // Pass-through: only the debug-info extension is answered by the mask.
  assert.equal(report.anisotropic.present, true, `${where}: EXT_texture_filter_anisotropic must still be returned`);
  assert.equal(report.anisotropic.constant, 0x84ff, `${where}: EXT_texture_filter_anisotropic constants pass through`);
  assert.equal(report.unknownExtensionIsNull, true, `${where}: an unknown extension still resolves to null`);

  // Native-code preservation for every patched method.
  assert.equal(report.tostring.getParameter, NATIVE_GET_PARAMETER_SOURCE, `${where}: getParameter.toString()`);
  assert.equal(report.tostring.getExtension, NATIVE_GET_EXTENSION_SOURCE, `${where}: getExtension.toString()`);

  // WebIDL coercion paths.
  assert.equal(report.coercion.string, report.unmaskedRenderer, `${where}: getParameter('37446') must be masked`);
  assert.equal(report.coercion.float, report.unmaskedRenderer, `${where}: getParameter(37446.9) must be masked`);
  assert.equal(report.coercion.negative, 'null', `${where}: getParameter(-1) keeps the native null`);
  assert.equal(report.coercion.nullValue, 'null', `${where}: getParameter(null) keeps the native null`);
  assert.equal(report.coercion.bigint, 'THREW TypeError', `${where}: getParameter(BigInt) keeps the native TypeError`);

  // Brand check and idempotency.
  assert.equal(report.crossContextCall, 'THREW TypeError', `${where}: the other context version must stay rejected`);
  assert.equal(report.applied.count, 1, `${where}: exactly one module application`);
  assert.deepEqual(report.applied.labels, ['webgl'], `${where}: only the webgl label is applied`);
  assert.deepEqual(report.applied.errors, [], `${where}: the module recorded no errors`);
}

/**
 * Double-injection probe: run the composed script again in the same document, then register the
 * same init script a second time and open a fresh page (the real navigation path).
 */
async function doubleInjectionProbe({ page, context, script }) {
  const before = await page.evaluate(() => ({
    count: window.__fbStealth.appliedCount(),
    labels: window.__fbStealth.appliedLabels(),
  }));

  const sameDocument = await page.evaluate((source) => {
    // eslint-disable-next-line no-eval
    (0, eval)(source);
    const gl = document.createElement('canvas').getContext('webgl');
    return {
      count: window.__fbStealth.appliedCount(),
      labels: window.__fbStealth.appliedLabels(),
      renderer: gl.getParameter(37446),
      errors: window.__fbStealth.errors.slice(),
      toString: WebGLRenderingContext.prototype.getParameter.toString(),
    };
  }, script);

  await context.addInitScript({ content: script });
  const freshPage = await context.newPage();
  let fresh;
  try {
    await freshPage.goto('about:blank');
    fresh = await freshPage.evaluate(() => {
      const gl = document.createElement('canvas').getContext('webgl');
      return {
        count: window.__fbStealth.appliedCount(),
        labels: window.__fbStealth.appliedLabels(),
        renderer: gl.getParameter(37446),
        vendor: gl.getParameter(0x9245),
        errors: window.__fbStealth.errors.slice(),
        toString: WebGLRenderingContext.prototype.getParameter.toString(),
      };
    });
  } finally {
    await freshPage.close();
  }
  return { before, sameDocument, fresh };
}

// -------------------------------------------------------------------------------------------------
// unit-level contract (no browser)
// -------------------------------------------------------------------------------------------------

test('the exported masking contract is complete and internally consistent', () => {
  assert.equal(webglModule.name, 'webgl');
  assert.equal(webglModule.order, 30);
  assert.equal(webglModule.label, 'webgl');
  assert.deepEqual([...webglModule.requires], []);
  assert.equal(typeof webglModule.buildSource, 'function');

  // Both context versions must be handled by one source, and every profile must be embedded.
  const source = buildWebglSource();
  assert.match(source, /WebGLRenderingContext/);
  assert.match(source, /WebGL2RenderingContext/);
  assert.match(source, /getParameter/);
  assert.match(source, /getExtension/);
  // Extension names carry no driver string, so the list must stay the browser's own (never extended).
  assert.doesNotMatch(source, /getSupportedExtensions/);
  for (const [profileName, profile] of Object.entries(WEBGL_GPU_PROFILES)) {
    assert.ok(source.includes(profile.vendor), `${profileName}: vendor embedded in the source`);
    for (const renderer of profile.renderers) {
      assert.ok(source.includes(renderer), `${profileName}: renderer ${renderer} embedded in the source`);
    }
  }
  // The suite must not smuggle a telltale string into the page inside its own source.
  assert.doesNotMatch(source, WEBGL_FORBIDDEN_PATTERN);

  // Fixed strings from the mission contract.
  assert.equal(WEBGL_MASK_STRINGS.vendor, 'WebGL');
  assert.equal(WEBGL_MASK_STRINGS.renderer, 'WebGL');
  assert.equal(WEBGL_MASK_STRINGS.versionWebgl1, 'WebGL 1.0 (OpenGL ES 2.0 Chromium)');
  assert.equal(WEBGL_MASK_STRINGS.versionWebgl2, 'WebGL 2.0 (OpenGL ES 3.0 Chromium)');
  assert.equal(WEBGL_MASK_STRINGS.shadingLanguageWebgl1, 'WebGL GLSL ES 1.0 (OpenGL ES GLSL ES 1.0 Chromium)');
  assert.equal(WEBGL_MASK_STRINGS.shadingLanguageWebgl2, 'WebGL GLSL ES 3.00 (OpenGL ES GLSL ES 3.0 Chromium)');
  assert.equal(WEBGL_CONSTANTS.UNMASKED_VENDOR_WEBGL, 37445);
  assert.equal(WEBGL_CONSTANTS.UNMASKED_RENDERER_WEBGL, 37446);

  // Profiles: a vendor plus at least one renderer each, and no cross-profile collisions.
  const vendors = [];
  const renderers = [];
  for (const profile of Object.values(WEBGL_GPU_PROFILES)) {
    assert.equal(typeof profile.vendor, 'string');
    assert.ok(profile.renderers.length >= 1);
    assert.ok(!vendors.includes(profile.vendor));
    vendors.push(profile.vendor);
    for (const renderer of profile.renderers) {
      assert.ok(!renderers.includes(renderer), `renderer ${renderer} must be unique`);
      renderers.push(renderer);
    }
  }

  // Probe coverage and the scanner itself.
  assert.ok(WEBGL_PROBE_PNAMES.length >= 25, 'the probe list must cover at least 25 pnames');
  assert.match(MEASURED_SWIFTSHADER_RENDERER, WEBGL_FORBIDDEN_PATTERN);
  assert.doesNotMatch('WebGL', WEBGL_FORBIDDEN_PATTERN);
  assert.doesNotMatch('NVIDIA GeForce RTX 4060', WEBGL_FORBIDDEN_PATTERN);
});

// -------------------------------------------------------------------------------------------------
// real browser: all three profiles, both context versions
// -------------------------------------------------------------------------------------------------

test('masks all three GPU profiles on WebGL1 and WebGL2 with no driver-string leak', async () => {
  /** @type {Array<{ gpuProfile: string, vendor: string, renderer: string }>} */
  const observed = [];

  for (const gpuProfile of PROFILES) {
    const probe = gpuProfile === 'nvidia' ? doubleInjectionProbe : null;
    const session = await openProfileSession(gpuProfile, `webgl-profile-${gpuProfile}`, probe);
    assertMaskedContext(session.contexts.webgl1, gpuProfile, false);
    assertMaskedContext(session.contexts.webgl2, gpuProfile, true);
    observed.push({
      gpuProfile,
      vendor: session.contexts.webgl1.unmaskedVendor,
      renderer: session.contexts.webgl1.unmaskedRenderer,
    });
    assert.equal(
      session.contexts.webgl1.unmaskedRenderer,
      session.contexts.webgl2.unmaskedRenderer,
      `${gpuProfile}: one renderer for the whole session (both context versions)`,
    );

    if (probe) {
      const extra = session.extra;
      assert.equal(extra.before.count, 1, 'one application before re-injection');
      // (a) same document, script evaluated a second time
      assert.equal(extra.sameDocument.count, 1, 're-evaluating the script in the same document must not re-apply');
      assert.deepEqual(extra.sameDocument.labels, ['webgl']);
      assert.ok(
        WEBGL_GPU_PROFILES[gpuProfile].renderers.includes(extra.sameDocument.renderer),
        'the second evaluation must not un-mask the renderer',
      );
      assert.deepEqual(extra.sameDocument.errors, []);
      assert.equal(extra.sameDocument.toString, NATIVE_GET_PARAMETER_SOURCE);
      // (b) the same init script registered twice, then a fresh navigation
      assert.equal(extra.fresh.count, 1, 'a duplicated init script must leave appliedCount at 1');
      assert.deepEqual(extra.fresh.labels, ['webgl']);
      assert.deepEqual(extra.fresh.errors, []);
      assert.equal(extra.fresh.vendor, WEBGL_GPU_PROFILES[gpuProfile].vendor);
      assert.ok(WEBGL_GPU_PROFILES[gpuProfile].renderers.includes(extra.fresh.renderer));
      assert.equal(extra.fresh.toString, NATIVE_GET_PARAMETER_SOURCE, 'a second install must not lose native source');
    }
  }

  // The masked renderer differs between nvidia / intel / apple.
  assert.equal(new Set(observed.map((entry) => entry.vendor)).size, 3, 'every profile has its own vendor');
  assert.equal(new Set(observed.map((entry) => entry.renderer)).size, 3, 'every profile has its own renderer');
  for (const entry of observed) {
    assert.equal(entry.vendor, WEBGL_GPU_PROFILES[entry.gpuProfile].vendor);
    assert.ok(WEBGL_GPU_PROFILES[entry.gpuProfile].renderers.includes(entry.renderer));
  }
});

test('the same session seed reports the same GPU across separate browser launches', async () => {
  const seed = 'webgl-determinism-seed';
  const first = await openProfileSession('intel', seed);
  const second = await openProfileSession('intel', seed);

  for (const [label, a, b] of [
    ['WebGL1', first.contexts.webgl1, second.contexts.webgl1],
    ['WebGL2', first.contexts.webgl2, second.contexts.webgl2],
  ]) {
    assert.equal(a.unmaskedVendor, b.unmaskedVendor, `${label}: vendor must be seed-stable`);
    assert.equal(a.unmaskedRenderer, b.unmaskedRenderer, `${label}: renderer variant must be seed-stable`);
    assert.ok(WEBGL_GPU_PROFILES.intel.renderers.includes(a.unmaskedRenderer));
  }
  // A seed-stable choice is still a per-session choice: it must differ from at least one other seed
  // (otherwise the variant table would be dead code and the "seed variant" requirement unmet).
  const other = await openProfileSession('intel', 'webgl-determinism-seed-2');
  const variants = new Set([first.contexts.webgl1.unmaskedRenderer, other.contexts.webgl1.unmaskedRenderer]);
  assert.equal(variants.size, 2, 'two different seeds must be able to select different renderer variants');
});

test('webglMask: false disables the module (the leak scan is not vacuous)', async () => {
  const real = await withStealthBrowser(
    { seed: 'webgl-disabled', gpuProfile: 'nvidia', modules: ['webgl'], webglMask: false },
    async ({ page, tripwire }) => {
      await page.goto('about:blank');
      const values = await page.evaluate(() => {
        const gl = document.createElement('canvas').getContext('webgl');
        const debugExtension = gl.getExtension('WEBGL_debug_renderer_info');
        return {
          vendor: gl.getParameter(debugExtension.UNMASKED_VENDOR_WEBGL),
          renderer: gl.getParameter(debugExtension.UNMASKED_RENDERER_WEBGL),
        };
      });
      assertNoExternalRequests(tripwire);
      return values;
    },
  );

  assert.notEqual(real.vendor, WEBGL_GPU_PROFILES.nvidia.vendor, 'disabled masking must leave the real vendor visible');
  assert.ok(
    !WEBGL_GPU_PROFILES.nvidia.renderers.includes(real.renderer),
    'disabled masking must leave the real renderer visible (otherwise the suite would be comparing itself with itself)',
  );
  // The real headless driver is a software/ANGLE vendor: exactly what the enabled suite must hide.
  assert.match(`${real.vendor} ${real.renderer}`, WEBGL_FORBIDDEN_PATTERN);
});

test('masks a WebGL context created in another realm (iframe) instead of leaking the real renderer', async () => {
  const result = await withStealthBrowser(
    { seed: 'webgl-cross-realm-seed', gpuProfile: 'nvidia', modules: ['webgl'] },
    async ({ page, tripwire }) => {
      await page.goto('about:blank');
      const probe = await page.evaluate(() => {
        const frame = document.createElement('iframe');
        document.body.appendChild(frame);
        const report = {};
        try {
          const innerCanvas = frame.contentWindow.document.createElement('canvas');
          const innerGl = innerCanvas.getContext('webgl');
          const innerCtor = frame.contentWindow.WebGLRenderingContext;
          report.distinctRealm = innerCtor !== WebGLRenderingContext;
          // Deliberately call THIS realm's patched methods on the other realm's context: `instanceof`
          // is false across realms, so only the native brand probe inside the mask can classify it.
          const extension = WebGLRenderingContext.prototype.getExtension.call(innerGl, 'WEBGL_debug_renderer_info');
          report.extension = {
            vendor: extension.UNMASKED_VENDOR_WEBGL,
            renderer: extension.UNMASKED_RENDERER_WEBGL,
          };
          report.unmaskedVendor = WebGLRenderingContext.prototype.getParameter.call(innerGl, 37445);
          report.unmaskedRenderer = WebGLRenderingContext.prototype.getParameter.call(innerGl, 37446);
          report.version = WebGLRenderingContext.prototype.getParameter.call(innerGl, 0x1f02);
          report.repeat = [
            WebGLRenderingContext.prototype.getParameter.call(innerGl, 37446),
            WebGLRenderingContext.prototype.getParameter.call(innerGl, 37446),
          ];
          // A receiver that is not a context must keep the native TypeError (never a masked answer).
          report.fakeReceiver = (() => {
            try {
              WebGLRenderingContext.prototype.getParameter.call({ drawingBufferWidth: 300 }, 37446);
              return 'NO THROW';
            } catch (error) {
              return `THREW ${error.name}`;
            }
          })();
          report.innerPatchSource = innerCtor.prototype.getParameter.toString();
        } finally {
          frame.remove();
        }
        report.errors = window.__fbStealth.errors.slice();
        return report;
      });
      assertNoExternalRequests(tripwire);
      return probe;
    },
  );

  assert.equal(result.distinctRealm, true, 'the iframe must be a distinct realm');
  assert.deepEqual(result.extension, { vendor: 37445, renderer: 37446 });
  assert.equal(result.unmaskedVendor, WEBGL_GPU_PROFILES.nvidia.vendor);
  assert.ok(
    WEBGL_GPU_PROFILES.nvidia.renderers.includes(result.unmaskedRenderer),
    `cross-realm renderer must be masked (got ${JSON.stringify(result.unmaskedRenderer)})`,
  );
  assert.equal(result.version, WEBGL_MASK_STRINGS.versionWebgl1);
  assert.equal(new Set(result.repeat).size, 1, 'the cross-realm answer must be stable');
  assert.equal(result.fakeReceiver, 'THREW TypeError', 'a non-context receiver must keep the native TypeError');
  assert.equal(result.innerPatchSource, NATIVE_GET_PARAMETER_SOURCE);
  assert.deepEqual(result.errors, []);
  assert.doesNotMatch(
    `${result.unmaskedVendor} ${result.unmaskedRenderer}`,
    WEBGL_FORBIDDEN_PATTERN,
    'the cross-realm path must not leak a driver string',
  );
});

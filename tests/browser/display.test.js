/**
 * Real-browser tests for the `display` step of the base module (`src/stealth/base.js`).
 *
 * The step makes the JS-level display surface agree with the fingerprint: `screen.*` metrics,
 * `window.devicePixelRatio`, `navigator.maxTouchPoints` (desktop = 0) and `navigator.cookieEnabled`.
 * A mismatch here is a classic "emulated device" tell, so it is asserted in a real Chromium.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { BASE_STEP_NAMES } from '../../src/stealth/base.js';
import { assertNoExternalRequests, withStealthBrowser } from '../helpers/stealth-browser.js';

test('display step is registered in the base step list', () => {
  assert.ok(BASE_STEP_NAMES.includes('display'), `steps: ${BASE_STEP_NAMES.join(', ')}`);
});

test('screen metrics, pixel ratio, touch points and cookie flag follow the fingerprint', async () => {
  const report = await withStealthBrowser(
    {
      modules: ['base'],
      seed: 'display-step-seed',
      screen: { width: 1600, height: 900, colorDepth: 24, devicePixelRatio: 2 },
    },
    async ({ page, tripwire }) => {
      const probe = await page.evaluate(() => ({
        width: screen.width,
        height: screen.height,
        availWidth: screen.availWidth,
        availHeight: screen.availHeight,
        colorDepth: screen.colorDepth,
        pixelDepth: screen.pixelDepth,
        devicePixelRatio: window.devicePixelRatio,
        maxTouchPoints: navigator.maxTouchPoints,
        cookieEnabled: navigator.cookieEnabled,
        widthEnum: Object.getOwnPropertyDescriptor(Screen.prototype, 'width')?.enumerable ?? null,
        sourceLeak: /display-step-seed|fbStealth/.test(String(Screen.prototype.width)),
      }));
      assertNoExternalRequests(tripwire);
      return probe;
    },
  );

  assert.deepEqual(report, {
    width: 1600,
    height: 900,
    availWidth: 1600,
    availHeight: 900,
    colorDepth: 24,
    pixelDepth: 24,
    devicePixelRatio: 2,
    maxTouchPoints: 0,
    cookieEnabled: true,
    widthEnum: true,
    sourceLeak: false,
  });
});
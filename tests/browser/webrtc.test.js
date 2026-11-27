/**
 * Real-browser tests for the WebRTC public-IP shield (`src/stealth/webrtc.js`).
 *
 * Everything is local: an http server on 127.0.0.1 serves the page and the shared stealth harness
 * aborts + records every non-loopback request. No STUN/TURN server is configured, so ICE only ever
 * produces host candidates and no UDP leaves the machine toward a third party.
 *
 * The tests are decisive because of one launch flag: `--disable-features=WebRtcHideLocalIpsWithMdns`
 * makes Chromium reveal the machine's **real** interface addresses instead of `*.local` mDNS names.
 * That lets a vanilla page be compared with a shielded page on the same host, so "the shield dropped
 * something" is measured, not assumed.
 *
 * Proven here:
 *   - a data-channel `RTCPeerConnection` still constructs, offers and gathers under the shield
 *     (`instanceof`, prototype identity, `constructor`, `generateCertificate`, `getStats`, native
 *     `toString` sources, and the `window.RTCPeerConnection` descriptor all intact);
 *   - the page is handed **no** blocked candidate — private, loopback, link-local, ULA, mDNS or a
 *     public address outside `allowedPublicIps` — through `onicecandidate` or `addEventListener`;
 *   - the local SDP the page can read carries no blocked address on any line (`a=candidate`, `c=`,
 *     `o=`), while the allowed relay/srflx fixture passes untouched;
 *   - a double injection leaves `appliedCount` at 1 and does not re-wrap the prototype;
 *   - the inlined rule source behaves like the Node helpers, and the shield degrades gracefully when
 *     `RTCPeerConnection` is absent.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { withStealthBrowser, assertNoExternalRequests } from '../helpers/stealth-browser.js';
import {
  buildStealthContext,
  buildStealthScript,
  getStealthModule,
  loadBuiltinModules,
  registerStealthModule,
} from '../../src/stealth/manager.js';
import {
  WEBRTC_RULES_SOURCE,
  WEBRTC_SHIELD_SOURCE,
  filterCandidate,
  isBlockedIp,
  isLeakyIp,
  parseIpAddress,
  webrtcModule,
} from '../../src/stealth/webrtc.js';

/** The operator-declared public egress; nothing else may be exposed. */
const ALLOWED_PUBLIC_IP = '203.0.113.10';

/** Force real interface addresses into ICE so the comparison below has something to filter. */
const REVEAL_LOCAL_IPS = ['--disable-features=WebRtcHideLocalIpsWithMdns'];

/** A relay candidate fixture that must survive every filter untouched. */
const ALLOWED_RELAY =
  'candidate:1 1 udp 41885439 203.0.113.10 50001 typ relay raddr 0.0.0.0 rport 50001 generation 0 network-cost 999';

const PAGE_HTML = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>webrtc shield fixture</title></head>
  <body><div id="app" data-fixture="webrtc">ready</div></body>
</html>`;

// The module self-registers on import; keep this test working even if a harness cleared the registry.
if (!getStealthModule('webrtc')) registerStealthModule(webrtcModule);

// -------------------------------------------------------------------------------------------------
// fixtures
// -------------------------------------------------------------------------------------------------

/** @type {{ server: http.Server, origin: string, close: () => Promise<void> } | null} */
let fixture = null;

async function startFixtureServer() {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(PAGE_HTML);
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
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

test.before(async () => {
  fixture = await startFixtureServer();
});

test.after(async () => {
  if (fixture) await fixture.close();
});

// -------------------------------------------------------------------------------------------------
// page-side probes (running inside the browser)
// -------------------------------------------------------------------------------------------------

/**
 * Open a data channel, offer, gather to completion and report everything the page can observe.
 *
 * @param {import('playwright').Page} page
 * @param {number} [timeoutMs]
 */
async function gather(page, timeoutMs = 8000) {
  return page.evaluate(async (limit) => {
    const out = {
      candidates: [],
      sdp: '',
      candidateLines: [],
      state: '',
      error: null,
      offerType: '',
      offerOwnKeys: [],
      offerIsDescription: false,
    };
    try {
      const pc = new RTCPeerConnection({ iceServers: [] });
      pc.onicecandidate = (event) => {
        if (event.candidate) out.candidates.push(event.candidate.candidate);
      };
      pc.createDataChannel('probe');
      const offer = await pc.createOffer();
      out.offerType = offer && offer.type ? offer.type : '';
      out.offerOwnKeys = offer && typeof offer === 'object' ? Object.getOwnPropertyNames(offer) : [];
      out.offerIsDescription = typeof RTCSessionDescription === 'function' && offer instanceof RTCSessionDescription;
      await pc.setLocalDescription(offer);
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, limit);
        const finish = () => {
          if (pc.iceGatheringState === 'complete') {
            clearTimeout(timer);
            resolve();
          }
        };
        pc.addEventListener('icegatheringstatechange', finish);
        finish();
      });
      out.state = pc.iceGatheringState;
      const local = pc.localDescription;
      out.sdp = local ? local.sdp : '';
      out.candidateLines = out.sdp.match(/a=candidate:[^\r\n]*/g) || [];
      try {
        pc.close();
      } catch (ignored) {
        /* a closed connection is fine */
      }
    } catch (error) {
      out.error = String(error && error.message ? error.message : error);
    }
    return out;
  }, timeoutMs);
}

// -------------------------------------------------------------------------------------------------
// tests
// -------------------------------------------------------------------------------------------------

test('a vanilla page leaks LAN addresses while the shielded page leaks none', { timeout: 180000 }, async () => {
  assert.ok(fixture, 'fixture server must be running');

  const vanilla = await withStealthBrowser(
    { seed: 'webrtc-vanilla', stealth: false, launchOptions: { extraArgs: REVEAL_LOCAL_IPS } },
    async ({ page, tripwire }) => {
      await page.goto(`${fixture.origin}/`, { waitUntil: 'domcontentloaded' });
      const result = await gather(page);
      assertNoExternalRequests(tripwire);
      return result;
    },
  );

  assert.equal(vanilla.error, null, `vanilla gathering failed: ${vanilla.error}`);
  assert.equal(vanilla.state, 'complete', 'ICE gathering must complete');
  assert.equal(vanilla.offerType, 'offer');
  assert.deepEqual(vanilla.offerOwnKeys, ['sdp', 'type'], 'Blink resolves createOffer with a plain dictionary');
  const vanillaObservable = [...vanilla.candidates, ...vanilla.candidateLines];
  assert.ok(
    vanillaObservable.length > 0,
    'the vanilla page must expose raw candidates, otherwise this comparison proves nothing',
  );
  const vanillaLeaks = vanillaObservable.filter((line) => filterCandidate(line.replace(/^a=/, ''), [ALLOWED_PUBLIC_IP]) === null);
  assert.ok(
    vanillaLeaks.length > 0,
    `the vanilla page must leak at least one blocked candidate; observed: ${JSON.stringify(vanillaObservable)}`,
  );

  const shielded = await withStealthBrowser(
    {
      seed: 'webrtc-shielded',
      allowedPublicIps: [ALLOWED_PUBLIC_IP],
      modules: ['webrtc'],
      launchOptions: { extraArgs: REVEAL_LOCAL_IPS },
    },
    async ({ page, tripwire }) => {
      await page.goto(`${fixture.origin}/`, { waitUntil: 'domcontentloaded' });
      const result = await gather(page);
      assertNoExternalRequests(tripwire);
      return result;
    },
  );

  assert.equal(shielded.error, null, `shielded gathering failed: ${shielded.error}`);
  assert.equal(shielded.state, 'complete', 'gathering must still complete when candidates are dropped');
  assert.deepEqual(
    shielded.offerOwnKeys,
    vanilla.offerOwnKeys,
    'the rewritten offer must keep the exact shape the browser produces',
  );

  // 1. Candidate events: every delivered candidate is one the rules keep.
  for (const line of shielded.candidates) {
    assert.notEqual(
      filterCandidate(line, [ALLOWED_PUBLIC_IP]),
      null,
      `a blocked candidate reached the page: ${line}`,
    );
    const address = (parseIpAddress(line.split(/\s+/)[4]) || {}).canonical;
    assert.equal(isBlockedIp(line.split(/\s+/)[4], [ALLOWED_PUBLIC_IP]), false, `leaked address ${address}`);
  }
  assert.equal(
    shielded.candidates.some((line) => vanillaLeaks.includes(line)),
    false,
    'no candidate that leaked in the vanilla page may reach the shielded page',
  );

  // 2. Local SDP: no candidate line, connection line or origin line may carry a blocked address.
  assert.equal(shielded.state, 'complete');
  for (const line of shielded.candidateLines) {
    assert.equal(
      filterCandidate(line.replace(/^a=/, ''), [ALLOWED_PUBLIC_IP]),
      line.replace(/^a=/, ''),
      `an SDP candidate line outside the allow list survived: ${line}`,
    );
  }
  const addressTokens = (shielded.sdp.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b|\b[0-9a-fA-F:]{6,}\b/g) || []).filter(
    (token) => parseIpAddress(token) !== null,
  );
  assert.ok(addressTokens.length > 0, 'the SDP must still contain addresses (the 0.0.0.0 placeholders)');
  for (const token of addressTokens) {
    assert.equal(isLeakyIp(token, [ALLOWED_PUBLIC_IP]), false, `the local SDP leaks ${token}`);
  }
  assert.equal(shielded.sdp.includes('.local'), false, 'no mDNS name may appear in the local SDP');
  assert.equal(/192\.168\.\d+\.\d+/.test(shielded.sdp), false, 'no private IPv4 may appear in the local SDP');
  assert.equal(/(^|[^\d])127\.\d+\.\d+\.\d+/.test(shielded.sdp), false, 'no loopback address may appear in the local SDP');
  assert.equal(shielded.sdp.includes('IN IP4 0.0.0.0'), true, 'the scrubbed origin/connection placeholder is written');
});

test('the shielded constructor keeps every surface a page can inspect', { timeout: 120000 }, async () => {
  assert.ok(fixture);
  const report = await withStealthBrowser(
    {
      seed: 'webrtc-surface',
      allowedPublicIps: [ALLOWED_PUBLIC_IP],
      modules: ['webrtc'],
      launchOptions: { extraArgs: REVEAL_LOCAL_IPS },
    },
    async ({ page, tripwire }) => {
      await page.goto(`${fixture.origin}/`, { waitUntil: 'domcontentloaded' });
      const result = await page.evaluate(async (allowedRelay) => {
        const out = {};
        const proto = RTCPeerConnection.prototype;
        const descriptor = (target, name) => {
          const found = Object.getOwnPropertyDescriptor(target, name);
          return found
            ? {
                get: typeof found.get,
                set: typeof found.set,
                value: typeof found.value,
                enumerable: !!found.enumerable,
                configurable: !!found.configurable,
                writable: 'writable' in found ? !!found.writable : null,
              }
            : null;
        };

        out.constructorType = typeof RTCPeerConnection;
        out.constructorSource = RTCPeerConnection.toString();
        out.constructorName = RTCPeerConnection.name;
        out.webkitSame = window.webkitRTCPeerConnection === window.RTCPeerConnection;
        out.windowDescriptor = descriptor(window, 'RTCPeerConnection');
        out.constructorDescriptor = descriptor(proto, 'constructor');
        out.onIceDescriptor = descriptor(proto, 'onicecandidate');
        out.localDescriptionDescriptor = descriptor(proto, 'localDescription');
        out.generateCertificate = typeof RTCPeerConnection.generateCertificate;
        out.createOfferSource = proto.createOffer.toString();
        out.createAnswerSource = proto.createAnswer.toString();
        out.setLocalDescriptionSource = proto.setLocalDescription.toString();
        out.addEventListenerSource = proto.addEventListener.toString();
        out.removeEventListenerSource = proto.removeEventListener.toString();
        out.localDescriptionGetterSource = Object.getOwnPropertyDescriptor(proto, 'localDescription').get.toString();
        out.onIceGetterSource = Object.getOwnPropertyDescriptor(proto, 'onicecandidate').get.toString();
        out.onIceSetterSource = Object.getOwnPropertyDescriptor(proto, 'onicecandidate').set.toString();
        out.kernel = window.__fbStealth
          ? { appliedCount: window.__fbStealth.appliedCount(), labels: window.__fbStealth.appliedLabels(), errors: window.__fbStealth.errors.slice() }
          : null;

        const pc = new RTCPeerConnection({ iceServers: [] });
        out.instanceOf = pc instanceof RTCPeerConnection;
        out.instanceOfWebkit = pc instanceof window.webkitRTCPeerConnection;
        out.prototypeIdentity = Object.getPrototypeOf(pc) === proto;
        out.constructorIdentity = pc.constructor === RTCPeerConnection;
        out.getStatsType = typeof pc.getStats;
        out.createDataChannelType = typeof pc.createDataChannel;
        out.defaultHandler = pc.onicecandidate;

        // --- candidate events, synthetic so the assertion does not depend on the network
        const viaHandler = [];
        const viaListener = [];
        const duplicateListener = [];
        const removedListener = [];
        const handler = function (event) {
          viaHandler.push({ self: this === pc, candidate: event.candidate ? event.candidate.candidate : null });
        };
        const listener = (event) => {
          viaListener.push(event.candidate ? event.candidate.candidate : null);
        };
        const duplicate = (event) => {
          duplicateListener.push(event.candidate ? event.candidate.candidate : null);
        };
        const removed = (event) => {
          removedListener.push(event.candidate ? event.candidate.candidate : null);
        };
        pc.onicecandidate = handler;
        out.handlerReadBack = pc.onicecandidate === handler;
        pc.addEventListener('icecandidate', listener);
        pc.addEventListener('icecandidate', duplicate);
        pc.addEventListener('icecandidate', duplicate); // native semantics: a duplicate add is ignored
        pc.addEventListener('icecandidate', removed);
        pc.removeEventListener('icecandidate', removed);

        const dispatch = (candidate) => {
          const event = new Event('icecandidate');
          if (candidate !== null) event.candidate = { candidate, sdpMid: '0', sdpMLineIndex: 0 };
          else event.candidate = null;
          pc.dispatchEvent(event);
        };
        dispatch('candidate:1 1 udp 2113937151 192.168.1.42 57005 typ host generation 0');
        dispatch('candidate:2 1 udp 2113937151 e25370cf-d12d-4c5e-b6a9-01b179d855df.local 57006 typ host');
        dispatch(allowedRelay);
        dispatch(null);

        out.viaHandler = viaHandler;
        out.viaListener = viaListener;
        out.duplicateListener = duplicateListener;
        out.removedListener = removedListener;

        pc.onicecandidate = null;
        out.handlerCleared = pc.onicecandidate === null;

        // --- native listener semantics that the wrapper has to preserve
        const dispatchTo = (target, candidate) => {
          const event = new Event('icecandidate');
          event.candidate = candidate === null ? null : { candidate, sdpMid: '0', sdpMLineIndex: 0 };
          target.dispatchEvent(event);
        };
        const semantics = {};
        // 1. removeEventListener must not clear an onicecandidate handler (separate registrations).
        const handlerPc = new RTCPeerConnection({ iceServers: [] });
        const handlerSeen = [];
        const sharedFn = (event) => handlerSeen.push(event.candidate ? event.candidate.candidate : null);
        handlerPc.onicecandidate = sharedFn;
        handlerPc.removeEventListener('icecandidate', sharedFn);
        dispatchTo(handlerPc, allowedRelay);
        semantics.handlerSurvivesRemoveEventListener = handlerSeen.length === 1;
        // 2. A `{ once: true }` listener is consumed by the first dispatch even when that event was
        //    filtered out, and the bookkeeping must not then block a fresh registration.
        const oncePc = new RTCPeerConnection({ iceServers: [] });
        const onceSeen = [];
        const onceFn = (event) => onceSeen.push(event.candidate ? event.candidate.candidate : null);
        oncePc.addEventListener('icecandidate', onceFn, { once: true });
        dispatchTo(oncePc, 'candidate:1 1 udp 2113937151 10.0.0.5 57005 typ host generation 0');
        dispatchTo(oncePc, allowedRelay);
        semantics.onceConsumedByFilteredEvent = onceSeen.length;
        oncePc.addEventListener('icecandidate', onceFn, { once: true });
        dispatchTo(oncePc, allowedRelay);
        semantics.onceReadditionWorks = onceSeen.length;
        semantics.onceReadditionValue = onceSeen[0];
        try {
          handlerPc.close();
          oncePc.close();
        } catch (ignored) {
          /* fine */
        }
        out.listenerSemantics = semantics;

        // --- offer/answer/setLocalDescription promises must still resolve
        const offer = await pc.createOffer();
        out.offerResolved = offer && offer.type === 'offer';
        out.offerOwnKeys = offer && typeof offer === 'object' ? Object.getOwnPropertyNames(offer) : [];
        out.offerIsDescription = offer instanceof RTCSessionDescription;
        await pc.setLocalDescription(offer);
        out.setLocalDescriptionResolved = true;
        out.createAnswerType = typeof pc.createAnswer;
        out.localDescriptionType = pc.localDescription ? pc.localDescription.type : '';
        out.localDescriptionIsDescription = pc.localDescription instanceof RTCSessionDescription;
        out.localDescriptionOwnKeys = pc.localDescription
          ? Object.getOwnPropertyNames(pc.localDescription).sort()
          : [];
        // A native rejection must pass through untouched: createAnswer in `have-local-offer` state.
        const other = new RTCPeerConnection({ iceServers: [] });
        other.createDataChannel('probe');
        out.answerRejection = await other.createAnswer().then(
          () => 'resolved',
          (error) => (error && error.name ? error.name : String(error)),
        );
        try {
          other.close();
        } catch (ignored) {
          /* fine */
        }
        try {
          pc.close();
        } catch (ignored) {
          /* fine */
        }
        return out;
      }, ALLOWED_RELAY);
      assertNoExternalRequests(tripwire);
      return result;
    },
  );

  assert.equal(report.constructorType, 'function');
  assert.equal(report.constructorName, 'RTCPeerConnection');
  assert.equal(
    report.constructorSource,
    'function RTCPeerConnection() { [native code] }',
    `the wrapped constructor must look native, got ${report.constructorSource}`,
  );
  assert.equal(report.webkitSame, true, 'webkitRTCPeerConnection must remain the same object');

  assert.deepEqual(report.windowDescriptor, {
    get: 'undefined',
    set: 'undefined',
    value: 'function',
    enumerable: false,
    configurable: true,
    writable: true,
  });
  assert.deepEqual(report.constructorDescriptor, {
    get: 'undefined',
    set: 'undefined',
    value: 'function',
    enumerable: false,
    configurable: true,
    writable: true,
  });
  assert.deepEqual(report.onIceDescriptor, {
    get: 'function',
    set: 'function',
    value: 'undefined',
    enumerable: true,
    configurable: true,
    writable: null,
  });
  assert.equal(report.localDescriptionDescriptor.get, 'function');
  assert.equal(report.localDescriptionDescriptor.enumerable, true);

  for (const [label, source] of Object.entries({
    createOffer: report.createOfferSource,
    createAnswer: report.createAnswerSource,
    setLocalDescription: report.setLocalDescriptionSource,
    addEventListener: report.addEventListenerSource,
    removeEventListener: report.removeEventListenerSource,
  })) {
    assert.equal(source, `function ${label}() { [native code] }`, `${label} must report native code, got ${source}`);
  }
  assert.equal(report.localDescriptionGetterSource, 'function get localDescription() { [native code] }');
  assert.equal(report.onIceGetterSource, 'function get onicecandidate() { [native code] }');
  assert.equal(report.onIceSetterSource, 'function set onicecandidate() { [native code] }');

  assert.equal(report.generateCertificate, 'function', 'the static generateCertificate must survive');
  assert.equal(report.getStatsType, 'function', 'the instance getStats must survive');
  assert.equal(report.createDataChannelType, 'function');
  assert.equal(report.instanceOf, true);
  assert.equal(report.instanceOfWebkit, true);
  assert.equal(report.prototypeIdentity, true);
  assert.equal(report.constructorIdentity, true, 'pc.constructor must be the wrapped constructor');
  assert.equal(report.defaultHandler, null, 'an unset onicecandidate reads back as null');

  assert.ok(report.kernel, 'the stealth kernel must be installed');
  assert.equal(report.kernel.appliedCount, 1, `exactly one module may be applied, got ${JSON.stringify(report.kernel)}`);
  assert.deepEqual(report.kernel.labels, ['webrtc']);
  assert.deepEqual(report.kernel.errors, []);

  // Candidate event filtering, through both delivery paths.
  assert.equal(report.handlerReadBack, true, 'the onicecandidate getter must return the assigned function');
  assert.deepEqual(
    report.viaHandler,
    [
      { self: true, candidate: ALLOWED_RELAY },
      { self: true, candidate: null },
    ],
    'the handler must see the allowed candidate and the end marker only, with `this` bound to the connection',
  );
  assert.deepEqual(
    report.viaListener,
    [ALLOWED_RELAY, null],
    'the listener must see the allowed candidate and the end marker',
  );
  assert.deepEqual(report.duplicateListener, [ALLOWED_RELAY, null], 'a duplicate addEventListener must not double-deliver');
  assert.deepEqual(report.removedListener, [], 'removeEventListener must stop delivery');
  assert.equal(report.handlerCleared, true);
  assert.deepEqual(report.listenerSemantics, {
    handlerSurvivesRemoveEventListener: true,
    onceConsumedByFilteredEvent: 0,
    onceReadditionWorks: 1,
    onceReadditionValue: ALLOWED_RELAY,
  });

  assert.equal(report.offerResolved, true);
  assert.deepEqual(report.offerOwnKeys, ['sdp', 'type'], 'a filtered offer keeps the native dictionary shape');
  assert.equal(report.setLocalDescriptionResolved, true);
  assert.equal(report.createAnswerType, 'function');
  assert.equal(report.answerRejection, 'InvalidStateError', 'native promise rejections must pass through');
  assert.equal(report.localDescriptionIsDescription, true, 'localDescription must stay an RTCSessionDescription');
  // An RTCSessionDescription instance keeps its attributes on the prototype, unlike the plain
  // dictionary createOffer() resolves with; the rewrite must not move them onto the instance.
  assert.deepEqual(report.localDescriptionOwnKeys, []);
});

test('a second injection does not re-patch the prototype', { timeout: 120000 }, async () => {
  assert.ok(fixture);
  const result = await withStealthBrowser(
    { seed: 'webrtc-double', allowedPublicIps: [ALLOWED_PUBLIC_IP], modules: ['webrtc'] },
    async ({ page, script, tripwire }) => {
      await page.goto(`${fixture.origin}/`, { waitUntil: 'domcontentloaded' });
      const before = await page.evaluate(() => ({
        appliedCount: window.__fbStealth.appliedCount(),
        labels: window.__fbStealth.appliedLabels(),
        constructor: window.RTCPeerConnection,
        createOffer: window.RTCPeerConnection.prototype.createOffer,
        addEventListener: window.RTCPeerConnection.prototype.addEventListener,
      }));
      const marker = 'webrtc-double-injection';
      await page.evaluate(
        ([source, tag]) => {
          window.__doubleInjectionTag = tag;
          // Re-run the exact composed init script, as a duplicated addInitScript would.
          (0, eval)(source);
        },
        [script, marker],
      );
      const after = await page.evaluate((tag) => ({
        tag: window.__doubleInjectionTag === tag,
        appliedCount: window.__fbStealth.appliedCount(),
        labels: window.__fbStealth.appliedLabels(),
        constructor: window.RTCPeerConnection,
        createOffer: window.RTCPeerConnection.prototype.createOffer,
        addEventListener: window.RTCPeerConnection.prototype.addEventListener,
        errors: window.__fbStealth.errors.slice(),
      }), marker);
      assertNoExternalRequests(tripwire);
      return { before, after };
    },
  );

  assert.equal(result.after.tag, true, 'the in-page re-evaluation really happened');
  assert.equal(result.before.appliedCount, 1);
  assert.equal(result.after.appliedCount, 1, 'the second injection must be a no-op');
  assert.deepEqual(result.after.labels, ['webrtc']);
  assert.equal(result.after.constructor, result.before.constructor, 'the constructor must not be wrapped twice');
  assert.equal(result.after.createOffer, result.before.createOffer, 'the prototype method must not be re-wrapped');
  assert.equal(result.after.addEventListener, result.before.addEventListener);
  assert.deepEqual(result.after.errors, []);
});

test('the inlined rules work in the page and the shield degrades without RTCPeerConnection', { timeout: 120000 }, async () => {
  assert.ok(fixture);
  const result = await withStealthBrowser({ seed: 'webrtc-inline', stealth: false }, async ({ page, tripwire }) => {
    await page.goto(`${fixture.origin}/`, { waitUntil: 'domcontentloaded' });
    const out = await page.evaluate(
      ([rulesSource, shieldSource, relay]) => {
        const rules = (0, eval)(rulesSource);
        const install = (0, eval)(shieldSource);
        const blockedCandidate = 'candidate:1 1 udp 2113937151 192.168.1.42 57005 typ host generation 0';
        const result = {
          relayKept: rules.filterCandidate(relay, []),
          relayKeptUnderAllowList: rules.filterCandidate(relay, ['203.0.113.10']),
          privateDropped: rules.filterCandidate(blockedCandidate, []),
          mdnsDropped: rules.filterCandidate(
            'candidate:2 1 udp 2113937151 abcd-1234.local 57006 typ host generation 0',
            [],
          ),
          sdpDrops: rules.filterSdp(
            [
              'v=0',
              'o=- 1 2 IN IP4 127.0.0.1',
              'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
              'c=IN IP4 192.168.1.42',
              `a=${blockedCandidate}`,
              `a=${relay}`,
              '',
            ].join('\r\n'),
            ['203.0.113.10'],
          ),
          noRules: install(null, [], null),
        };
        // Graceful degradation: with RTCPeerConnection gone the shield must report why, not throw.
        delete window.RTCPeerConnection;
        delete window.webkitRTCPeerConnection;
        result.missing = install(rules, [], null);
        result.stillMissing = typeof window.RTCPeerConnection;
        return result;
      },
      [WEBRTC_RULES_SOURCE, WEBRTC_SHIELD_SOURCE, ALLOWED_RELAY],
    );
    assertNoExternalRequests(tripwire);
    return out;
  });

  assert.equal(result.relayKept, ALLOWED_RELAY, 'an allowed relay candidate fixture must pass untouched');
  assert.equal(result.relayKeptUnderAllowList, ALLOWED_RELAY);
  assert.equal(result.privateDropped, null);
  assert.equal(result.mdnsDropped, null);
  assert.equal(result.noRules.reason, 'no-rules');

  assert.equal(result.sdpDrops.includes('192.168.1.42'), false);
  assert.equal(result.sdpDrops.includes('127.0.0.1'), false);
  assert.ok(result.sdpDrops.includes(`a=${ALLOWED_RELAY}`));
  assert.ok(result.sdpDrops.includes('IN IP4 0.0.0.0'));

  assert.equal(result.missing.applied, false);
  assert.equal(result.missing.reason, 'no-rtcpeerconnection');
  assert.deepEqual(result.missing.patched, []);
  assert.equal(result.stillMissing, 'undefined', 'the shield must not resurrect a deleted constructor');
});

test('installs through the manager module-discovery path used by the daemon', { timeout: 120000 }, async () => {
  assert.ok(fixture);
  // Register the module the way every runtime does: dynamic import through loadBuiltinModules(), not
  // a hand-registered spec. `strict: false` keeps this test independent of modules other tasks own.
  const loaded = await loadBuiltinModules({ strict: false, only: ['webrtc'] });
  assert.ok(loaded.includes('webrtc'), `loadBuiltinModules must discover webrtc, loaded: ${JSON.stringify(loaded)}`);

  const result = await withStealthBrowser({ seed: 'webrtc-discovery', stealth: false }, async ({ context, tripwire }) => {
    const stealthContext = buildStealthContext(
      { seed: 'webrtc-discovery', allowedPublicIps: [ALLOWED_PUBLIC_IP] },
      { seed: 'webrtc-discovery', modules: ['webrtc'], allowedPublicIps: [ALLOWED_PUBLIC_IP] },
    );
    const script = buildStealthScript(stealthContext);
    assert.ok(script.includes('/*@stealth-module:webrtc*/'), 'the composed script must carry the webrtc section');
    await context.addInitScript({ content: script });
    const page = await context.newPage();
    await page.goto(`${fixture.origin}/`, { waitUntil: 'domcontentloaded' });
    const probe = await page.evaluate(async () => {
      const out = {
        labels: window.__fbStealth ? window.__fbStealth.appliedLabels() : null,
        errors: window.__fbStealth ? window.__fbStealth.errors.slice() : null,
        constructorSource: RTCPeerConnection.toString(),
        createOfferSource: RTCPeerConnection.prototype.createOffer.toString(),
      };
      const pc = new RTCPeerConnection({ iceServers: [] });
      out.instanceOf = pc instanceof RTCPeerConnection;
      pc.createDataChannel('probe');
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      out.sdp = pc.localDescription ? pc.localDescription.sdp : '';
      try {
        pc.close();
      } catch (ignored) {
        /* fine */
      }
      return out;
    });
    assertNoExternalRequests(tripwire);
    return probe;
  });

  assert.deepEqual(result.labels, ['webrtc']);
  assert.deepEqual(result.errors, []);
  assert.equal(result.constructorSource, 'function RTCPeerConnection() { [native code] }');
  assert.equal(result.createOfferSource, 'function createOffer() { [native code] }');
  assert.equal(result.instanceOf, true);
  const tokens = (result.sdp.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b|\b[0-9a-fA-F:]{6,}\b/g) || []).filter(
    (token) => parseIpAddress(token) !== null,
  );
  for (const token of tokens) {
    assert.equal(isLeakyIp(token, [ALLOWED_PUBLIC_IP]), false, `the composed script leaked ${token}`);
  }
});

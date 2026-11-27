/**
 * Unit tests for the WebRTC shield's pure rules (`src/stealth/webrtc.js`).
 *
 * These run in plain Node — no browser — because `isBlockedIp`, `filterCandidate` and `filterSdp` are
 * the whole decision surface: the page-side shield calls the very same functions through
 * {@link WEBRTC_RULES_SOURCE} (their `.toString()` sources, concatenated), and one test below proves
 * that inlined copy is behaviourally identical and free of module-scope references.
 *
 * Coverage:
 *   - every blocked IPv4/IPv6 range from the mission, plus CGNAT, multicast, unspecified, mapping;
 *   - mDNS/hostname/garbage fail-closed behaviour;
 *   - the `allowedPublicIps` allow list (public-not-listed blocked, private never whitelisted);
 *   - candidate lines: host / mdns / loopback / link-local / ULA / srflx / relay / raddr;
 *   - SDP: candidate removal, `c=` and `o=` scrubbing, structure repair, byte-exact round trips.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CANDIDATE_PREFIX,
  WEBRTC_MODULE_NAME,
  WEBRTC_MODULE_ORDER,
  WEBRTC_RULES_SOURCE,
  WEBRTC_SHIELD_SOURCE,
  buildWebrtcSource,
  candidateLineIsBlocked,
  filterCandidate,
  filterSdp,
  installWebrtcShield,
  isBlockedIp,
  isLeakyIp,
  isUnspecifiedIp,
  normalizeAllowedIps,
  parseCandidateLine,
  parseIpAddress,
  splitSdpLines,
  webrtcModule,
} from '../../src/stealth/webrtc.js';

/** Address used as "the operator's declared public egress" throughout the suite. */
const ALLOWED_PUBLIC_IP = '203.0.113.10';

/** A second public address that is deliberately *not* in the allow list. */
const OTHER_PUBLIC_IP = '198.51.100.7';

// -------------------------------------------------------------------------------------------------
// helpers
// -------------------------------------------------------------------------------------------------

/** Build a CRLF SDP body from lines. */
function crlf(lines) {
  return lines.join('\r\n') + '\r\n';
}

/** Build an LF-only SDP body from lines. */
function lf(lines) {
  return lines.join('\n') + '\n';
}

/** A host candidate as Chromium writes it. */
function hostCandidate(address, port = 57005) {
  return `candidate:3635869558 1 udp 2113937151 ${address} ${port} typ host generation 0 network-cost 999`;
}

/** A server-reflexive candidate; `relatedAddress` defaults to the Chromium placeholder. */
function srflxCandidate(address, relatedAddress = '0.0.0.0', port = 50000) {
  return (
    `candidate:842163049 1 udp 1677729535 ${address} ${port} typ srflx ` +
    `raddr ${relatedAddress} rport ${port} generation 0 network-cost 999`
  );
}

/** A relay candidate (the only kind that survives a strict allow list in production). */
function relayCandidate(address = ALLOWED_PUBLIC_IP, port = 50001) {
  return (
    `candidate:1 1 udp 41885439 ${address} ${port} typ relay ` +
    `raddr 0.0.0.0 rport ${port} generation 0 network-cost 999`
  );
}

// -------------------------------------------------------------------------------------------------
// isBlockedIp
// -------------------------------------------------------------------------------------------------

test('isBlockedIp blocks every private, loopback, link-local, CGNAT, reserved and mDNS address', () => {
  const blocked = [
    // RFC 1918 private
    '10.0.0.5',
    '10.255.255.255',
    '172.16.3.4',
    '172.31.255.254',
    '192.168.1.2',
    '192.168.0.1',
    // link-local / loopback / unspecified
    '169.254.1.1',
    '127.0.0.1',
    '127.255.255.254',
    '0.0.0.0',
    // carrier-grade NAT shared space
    '100.64.0.1',
    '100.127.255.255',
    // multicast, reserved, broadcast
    '224.0.0.1',
    '239.255.255.255',
    '240.0.0.1',
    '255.255.255.255',
    // IPv6
    '::1',
    '::',
    'fc00::1',
    'FD12:3456::1',
    'fe80::1',
    'fe80::1%eth0',
    'fec0::1',
    'ff02::1',
    // IPv4-mapped / IPv4-compatible IPv6 wrappers around private addresses
    '::ffff:192.168.1.5',
    '::ffff:10.1.2.3',
    '::192.168.1.5',
    // mDNS and any other hostname: we cannot vouch for it
    'abcd-1234.local',
    'ABCD.LOCAL',
    'e25370cf-d12d-4c5e-b6a9-01b179d855df.local',
    'example.com',
    '',
    'not-an-ip',
    '10.0.0.256',
    '1.2.3',
  ];
  for (const address of blocked) {
    assert.equal(isBlockedIp(address, []), true, `${JSON.stringify(address)} must be blocked`);
  }
  assert.equal(isBlockedIp(null, []), true, 'a null address must be blocked');
  assert.equal(isBlockedIp(undefined, []), true, 'an undefined address must be blocked');
});

test('isBlockedIp allows public addresses when no allow list is configured', () => {
  const open = [
    ALLOWED_PUBLIC_IP,
    OTHER_PUBLIC_IP,
    '8.8.8.8',
    '1.1.1.1',
    '172.32.0.1', // just outside 172.16/12
    '192.169.0.1', // just outside 192.168/16
    '2001:db8::1',
    '2606:4700:4700::1111',
    '::ffff:203.0.113.10', // IPv4-mapped public address
  ];
  for (const address of open) {
    assert.equal(isBlockedIp(address, []), false, `${address} must not be blocked`);
  }
});

test('allowedPublicIps narrows public addresses but never whitelists a private one', () => {
  const allow = [ALLOWED_PUBLIC_IP];
  assert.equal(isBlockedIp(ALLOWED_PUBLIC_IP, allow), false, 'the declared egress IP must pass');
  assert.equal(isBlockedIp(OTHER_PUBLIC_IP, allow), true, 'another public IP must be blocked');
  assert.equal(isBlockedIp('8.8.8.8', allow), true);
  assert.equal(isBlockedIp('192.168.1.2', ['192.168.1.2']), true, 'private stays blocked even when listed');
  assert.equal(isBlockedIp('10.0.0.5', [ALLOWED_PUBLIC_IP]), true);
  assert.equal(isBlockedIp('abcd.local', [ALLOWED_PUBLIC_IP]), true);
  assert.equal(
    isBlockedIp('::ffff:203.0.113.10', allow),
    false,
    'an IPv4-mapped form of an allowed address must match the IPv4 allow-list entry',
  );
  assert.equal(
    isBlockedIp('2001:db8::1', ['2001:0db8:0000:0000:0000:0000:0000:0001']),
    false,
    'the allow list compares canonical addresses, not strings',
  );
  assert.equal(isBlockedIp(ALLOWED_PUBLIC_IP, ALLOWED_PUBLIC_IP), false, 'a bare string allow list is accepted');
});

test('isLeakyIp ignores the unspecified placeholder but still reports private addresses', () => {
  assert.equal(isLeakyIp('0.0.0.0', []), false);
  assert.equal(isLeakyIp('::', []), false);
  assert.equal(isLeakyIp('192.168.1.2', []), true);
  assert.equal(isLeakyIp('127.0.0.1', []), true);
  assert.equal(isLeakyIp(ALLOWED_PUBLIC_IP, []), false);
  assert.equal(isLeakyIp(OTHER_PUBLIC_IP, [ALLOWED_PUBLIC_IP]), true);
});

test('isUnspecifiedIp and normalizeAllowedIps behave', () => {
  assert.equal(isUnspecifiedIp('0.0.0.0'), true);
  assert.equal(isUnspecifiedIp('::'), true);
  assert.equal(isUnspecifiedIp('::ffff:0.0.0.0'), true);
  assert.equal(isUnspecifiedIp('10.0.0.1'), false);
  assert.equal(isUnspecifiedIp('garbage'), false);

  assert.deepEqual(normalizeAllowedIps([ALLOWED_PUBLIC_IP, ALLOWED_PUBLIC_IP, 'bogus', '2001:DB8::1']), [
    ALLOWED_PUBLIC_IP,
    '2001:0db8:0000:0000:0000:0000:0000:0001',
  ]);
  assert.deepEqual(normalizeAllowedIps(null), []);
  assert.deepEqual(normalizeAllowedIps(undefined), []);
  assert.deepEqual(normalizeAllowedIps([]), []);
});

test('parseIpAddress canonicalises both families', () => {
  assert.deepEqual(parseIpAddress('192.168.001.010').canonical, '192.168.1.10');
  assert.equal(parseIpAddress('2001:DB8::1').canonical, '2001:0db8:0000:0000:0000:0000:0000:0001');
  assert.deepEqual(parseIpAddress('::ffff:203.0.113.10').octets, [203, 0, 113, 10]);
  assert.equal(parseIpAddress('ab-cd.local'), null);
  assert.equal(parseIpAddress(''), null);
  assert.equal(parseIpAddress('[::1]').canonical, '0000:0000:0000:0000:0000:0000:0000:0001');
});

// -------------------------------------------------------------------------------------------------
// candidate parsing + filtering
// -------------------------------------------------------------------------------------------------

test('parseCandidateLine reads the RFC 5245 field order', () => {
  const entry = parseCandidateLine(`a=${hostCandidate('192.168.1.42', 54733)}`);
  assert.ok(entry);
  assert.equal(entry.address, '192.168.1.42');
  assert.equal(entry.port, '54733');
  assert.equal(entry.transport, 'udp');
  assert.equal(entry.type, 'host');
  assert.equal(entry.relatedAddress, null);

  const reflexive = parseCandidateLine(srflxCandidate(ALLOWED_PUBLIC_IP, '10.0.0.5', 50002));
  assert.equal(reflexive.type, 'srflx');
  assert.equal(reflexive.relatedAddress, '10.0.0.5');
  assert.equal(reflexive.relatedPort, '50002');

  assert.equal(parseCandidateLine('a=candidate:garbage'), null);
  assert.equal(parseCandidateLine('a=extmap-allow-mixed'), null);
  assert.equal(parseCandidateLine(''), null);
  assert.equal(parseCandidateLine(null), null);
  assert.equal(CANDIDATE_PREFIX, 'candidate:');
});

test('filterCandidate drops blocked candidates and keeps allowed srflx/relay lines untouched', () => {
  const allow = [ALLOWED_PUBLIC_IP];
  const dropped = {
    'private IPv4 host': hostCandidate('192.168.1.42'),
    'ten-dot host': hostCandidate('10.0.0.5'),
    '172.16 host': hostCandidate('172.16.3.4'),
    'link-local host': hostCandidate('169.254.1.1'),
    'loopback host': hostCandidate('127.0.0.1'),
    'mDNS host': hostCandidate('e25370cf-d12d-4c5e-b6a9-01b179d855df.local'),
    'link-local IPv6 host':
      'candidate:2741489589 1 udp 2122260223 fe80::1 54733 typ host generation 0 network-cost 999',
    'ULA IPv6 host': 'candidate:2741489589 1 udp 2122260223 fc00::1 54733 typ host generation 0 network-cost 999',
    'public but not on the allow list': hostCandidate(OTHER_PUBLIC_IP),
    'srflx whose raddr leaks the LAN address': srflxCandidate(ALLOWED_PUBLIC_IP, '10.0.0.5'),
    'unparseable candidate': 'candidate:only-three-fields 1 udp',
  };
  for (const [label, line] of Object.entries(dropped)) {
    assert.equal(filterCandidate(line, allow), null, `${label} must be dropped`);
  }

  const kept = {
    'allowed srflx with the Chromium raddr placeholder': srflxCandidate(ALLOWED_PUBLIC_IP),
    'allowed relay': relayCandidate(),
    'allowed srflx with an allowed public raddr': srflxCandidate(ALLOWED_PUBLIC_IP, ALLOWED_PUBLIC_IP),
  };
  for (const [label, line] of Object.entries(kept)) {
    assert.equal(filterCandidate(line, allow), line, `${label} must pass untouched`);
  }
});

test('filterCandidate with an empty allow list keeps public candidates but still drops private ones', () => {
  const publicSrflx = srflxCandidate(OTHER_PUBLIC_IP);
  assert.equal(filterCandidate(publicSrflx, []), publicSrflx);
  assert.equal(filterCandidate(relayCandidate(), []), relayCandidate());
  assert.equal(filterCandidate(hostCandidate('192.168.1.42'), []), null);
  assert.equal(filterCandidate(hostCandidate('abcd.local'), []), null);
  assert.equal(filterCandidate(srflxCandidate(OTHER_PUBLIC_IP, '192.168.1.42'), []), null);
});

test('filterCandidate handles end-of-candidates, the a= prefix and RTCIceCandidate objects', () => {
  assert.equal(filterCandidate('', []), '', 'an empty candidate is the end-of-candidates marker');
  assert.equal(filterCandidate('   ', []), '   ');
  const prefixed = `a=${hostCandidate('192.168.1.42')}`;
  assert.equal(filterCandidate(prefixed, []), null);
  const allowedPrefixed = `a=${srflxCandidate(ALLOWED_PUBLIC_IP)}`;
  assert.equal(filterCandidate(allowedPrefixed, [ALLOWED_PUBLIC_IP]), allowedPrefixed);

  const allowedObject = { candidate: srflxCandidate(ALLOWED_PUBLIC_IP), sdpMid: '0', sdpMLineIndex: 0 };
  assert.equal(filterCandidate(allowedObject, [ALLOWED_PUBLIC_IP]), allowedObject, 'the object identity survives');
  assert.equal(filterCandidate({ candidate: hostCandidate('192.168.1.42') }, []), null);
  const endOfCandidates = { candidate: '' };
  assert.equal(filterCandidate(endOfCandidates, []), endOfCandidates, 'the end-of-candidates marker survives');
  assert.equal(filterCandidate(null, []), null);
  assert.equal(filterCandidate(42, []), null);
});

test('candidateLineIsBlocked reports the same decision as filterCandidate', () => {
  assert.equal(candidateLineIsBlocked(srflxCandidate(ALLOWED_PUBLIC_IP), [ALLOWED_PUBLIC_IP]), false);
  assert.equal(candidateLineIsBlocked(hostCandidate('10.0.0.5'), []), true);
  assert.equal(candidateLineIsBlocked('candidate:broken', []), true);
});

// -------------------------------------------------------------------------------------------------
// splitSdpLines
// -------------------------------------------------------------------------------------------------

test('splitSdpLines keeps every terminator so a filtered body can round-trip', () => {
  const body = 'v=0\r\ns=-\r\nt=0 0\r\n';
  assert.deepEqual(splitSdpLines(body), [
    { line: 'v=0', eol: '\r\n' },
    { line: 's=-', eol: '\r\n' },
    { line: 't=0 0', eol: '\r\n' },
  ]);
  assert.deepEqual(splitSdpLines('v=0\ns=-'), [
    { line: 'v=0', eol: '\n' },
    { line: 's=-', eol: '' },
  ]);
  assert.deepEqual(splitSdpLines(''), []);
  assert.deepEqual(splitSdpLines(null), []);
  // Lone-CR bodies must not collapse into one line.
  assert.deepEqual(splitSdpLines('v=0\rs=-\r'), [
    { line: 'v=0', eol: '\r' },
    { line: 's=-', eol: '\r' },
  ]);
});

// -------------------------------------------------------------------------------------------------
// filterSdp
// -------------------------------------------------------------------------------------------------

/** A Chromium-shaped data-channel offer whose local description leaks the LAN address. */
function leakyOffer({ connectionLine = 'c=IN IP4 192.168.100.115' } = {}) {
  return crlf([
    'v=0',
    'o=- 4611731400430051336 2 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    'a=group:BUNDLE 0',
    'a=extmap-allow-mixed',
    'a=msid-semantic: WMS',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    connectionLine,
    `a=${hostCandidate('192.168.100.115')}`,
    `a=${hostCandidate('e25370cf-d12d-4c5e-b6a9-01b179d855df.local', 54229)}`,
    `a=${srflxCandidate(ALLOWED_PUBLIC_IP)}`,
    'a=ice-ufrag:8zKX',
    'a=ice-pwd:0123456789abcdef0123456789',
    'a=setup:actpass',
    'a=mid:0',
  ]);
}

test('filterSdp removes every blocked candidate line and keeps the allowed srflx line', () => {
  const sdp = leakyOffer();
  const filtered = filterSdp(sdp, [ALLOWED_PUBLIC_IP]);

  assert.equal(filtered.includes('192.168.100.115'), false, 'the private address must be gone');
  assert.equal(filtered.includes('.local'), false, 'the mDNS name must be gone');
  assert.equal(filtered.includes('127.0.0.1'), false, 'the loopback origin address must be scrubbed');
  assert.ok(filtered.includes(`a=${srflxCandidate(ALLOWED_PUBLIC_IP)}`), 'the allowed srflx line must be kept');

  const candidateLines = filtered.split('\r\n').filter((line) => line.startsWith('a=candidate:'));
  assert.equal(candidateLines.length, 1, `exactly one candidate line must survive, got ${candidateLines.length}`);
  assert.match(candidateLines[0], new RegExp(ALLOWED_PUBLIC_IP.replace(/\./g, '\\.')));

  // Everything that carries no address is byte-identical.
  for (const line of ['v=0', 's=-', 't=0 0', 'a=group:BUNDLE 0', 'a=ice-ufrag:8zKX', 'a=setup:actpass', 'a=mid:0']) {
    assert.ok(filtered.split('\r\n').includes(line), `${line} must be preserved`);
  }
  assert.ok(filtered.includes('o=- 4611731400430051336 2 IN IP4 0.0.0.0'), 'the origin address is scrubbed, not mangled');
  assert.ok(filtered.includes('m=application 9 UDP/DTLS/SCTP webrtc-datachannel'), 'the media line is preserved');

  // Line endings survive.
  assert.equal(/(^|[^\r])\n/.test(filtered), false, 'CRLF must stay CRLF');
});

test('filterSdp repairs a media section that lost the connection line it inherited', () => {
  const filtered = filterSdp(leakyOffer(), []);
  assert.equal(filtered.includes('c=IN IP4 192.168.100.115'), false);
  assert.ok(filtered.includes('c=IN IP4 0.0.0.0'), 'a placeholder connection line must be restored');
  const mediaIndex = filtered.indexOf('m=application');
  const sessionPart = filtered.slice(0, mediaIndex);
  assert.ok(sessionPart.includes('c=IN IP4 0.0.0.0'), 'the placeholder must be session level, before the media section');
});

test('filterSdp keeps a section connection line when the session already provides one', () => {
  const sdp = crlf([
    'v=0',
    'o=- 1 2 IN IP4 0.0.0.0',
    's=-',
    't=0 0',
    'c=IN IP4 0.0.0.0',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 192.168.1.9',
    `a=${hostCandidate('192.168.1.9')}`,
  ]);
  const filtered = filterSdp(sdp, []);
  assert.equal(filtered.includes('192.168.1.9'), false);
  assert.equal(filtered.split('\r\n').filter((line) => line.startsWith('c=')).length, 1, 'no duplicate c= line');
  assert.ok(filtered.includes('c=IN IP4 0.0.0.0'));
});

test('filterSdp drops a blocked session-level connection line and substitutes the placeholder', () => {
  const sdp = crlf([
    'v=0',
    'o=- 1 2 IN IP4 10.1.2.3',
    's=-',
    't=0 0',
    'c=IN IP4 10.1.2.3',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'a=ice-ufrag:aaaa',
  ]);
  const filtered = filterSdp(sdp, []);
  assert.equal(filtered.includes('10.1.2.3'), false, 'the private session address is gone from both lines');
  assert.ok(filtered.includes('c=IN IP4 0.0.0.0'));
  assert.ok(filtered.includes('m=audio 9 UDP/TLS/RTP/SAVPF 111'));
});

test('filterSdp scrubs an IPv6 origin address to the IPv6 placeholder', () => {
  const sdp = crlf(['v=0', 'o=- 1 2 IN IP6 fe80::1', 's=-', 't=0 0', 'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'c=IN IP6 fe80::1']);
  const filtered = filterSdp(sdp, []);
  assert.equal(/fe80:/i.test(filtered), false);
  assert.ok(filtered.startsWith('v=0\r\no=- 1 2 IN IP6 ::\r\n'));
  assert.ok(filtered.includes('c=IN IP6 ::'));
});

test('filterSdp returns the identical string when nothing needs filtering', () => {
  const clean = crlf([
    'v=0',
    'o=- 1 2 IN IP4 0.0.0.0',
    's=-',
    't=0 0',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    `a=${relayCandidate()}`,
    'a=ice-ufrag:abcd',
  ]);
  assert.equal(filterSdp(clean, [ALLOWED_PUBLIC_IP]), clean);
  assert.equal(filterSdp(clean, []), clean);

  const lfBody = lf(['v=0', 'o=- 1 2 IN IP4 0.0.0.0', 'm=audio 9 RTP/SAVPF 111', `a=${relayCandidate()}`]);
  assert.equal(filterSdp(lfBody, []), lfBody);
  assert.equal(filterSdp('', []), '');
  assert.equal(filterSdp(null, []), null);
  assert.equal(filterSdp(undefined, []), undefined);
  assert.equal(filterSdp(123, []), 123);
});

test('filterSdp preserves an LF-only body when it drops a line', () => {
  const sdp = lf([
    'v=0',
    'o=- 1 2 IN IP4 127.0.0.1',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 192.168.1.50',
    `a=${hostCandidate('192.168.1.50')}`,
    'a=ice-ufrag:abcd',
  ]);
  const filtered = filterSdp(sdp, []);
  assert.equal(filtered.includes('\r'), false, 'no CRLF may be introduced into an LF body');
  assert.equal(filtered.includes('192.168.1.50'), false);
  assert.ok(filtered.endsWith('a=ice-ufrag:abcd\n'));
  assert.ok(filtered.includes('c=IN IP4 0.0.0.0'));
});

test('filterSdp keeps a body without a trailing newline intact', () => {
  const sdp = 'v=0\r\no=- 1 2 IN IP4 0.0.0.0\r\nm=audio 9 RTP/SAVPF 111\r\nc=IN IP4 0.0.0.0\r\na=ice-ufrag:abcd';
  assert.equal(filterSdp(sdp, []), sdp);
  const leaky = 'v=0\r\no=- 1 2 IN IP4 0.0.0.0\r\nm=audio 9 RTP/SAVPF 111\r\nc=IN IP4 0.0.0.0\r\na=ice-ufrag:abcd\r\na=candidate:x 1 udp 1 10.0.0.5 1 typ host';
  const filtered = filterSdp(leaky, []);
  assert.equal(filtered.includes('10.0.0.5'), false);
  // Dropping the unterminated last line leaves the previous line's own CRLF in place: the body must
  // not gain a second terminator and must not lose the one it had.
  assert.ok(filtered.endsWith('a=ice-ufrag:abcd\r\n'), 'the preceding line keeps exactly one terminator');
});

test('filterSdp enforces the allow list inside the SDP and drops unparseable candidate lines', () => {
  const sdp = crlf([
    'v=0',
    'o=- 1 2 IN IP4 0.0.0.0',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'c=IN IP4 0.0.0.0',
    `a=${srflxCandidate(OTHER_PUBLIC_IP)}`,
    'a=candidate:broken 1 udp',
    `a=${relayCandidate()}`,
  ]);
  const filtered = filterSdp(sdp, [ALLOWED_PUBLIC_IP]);
  assert.equal(filtered.includes(OTHER_PUBLIC_IP), false, 'a public address outside the allow list must be dropped');
  assert.ok(filtered.includes(`a=${relayCandidate()}`));
  assert.equal(filtered.includes('candidate:broken'), false);
});

test('filterSdp handles multi-section bodies and IPv4-mapped candidate addresses', () => {
  const sdp = crlf([
    'v=0',
    'o=- 1 2 IN IP4 0.0.0.0',
    's=-',
    't=0 0',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'c=IN IP4 0.0.0.0',
    `a=${hostCandidate('::ffff:192.168.1.7')}`,
    `a=${relayCandidate()}`,
    'a=mid:0',
    'm=video 9 UDP/TLS/RTP/SAVPF 96',
    'c=IN IP4 169.254.7.7',
    `a=${hostCandidate('169.254.7.7')}`,
    'a=mid:1',
  ]);
  const filtered = filterSdp(sdp, [ALLOWED_PUBLIC_IP]);
  assert.equal(filtered.includes('192.168.1.7'), false);
  assert.equal(filtered.includes('169.254.7.7'), false);
  assert.ok(filtered.includes(`a=${relayCandidate()}`));
  assert.deepEqual(
    filtered.split('\r\n').filter((line) => line.startsWith('m=')),
    ['m=audio 9 UDP/TLS/RTP/SAVPF 111', 'm=video 9 UDP/TLS/RTP/SAVPF 96'],
  );
  assert.ok(filtered.includes('a=mid:1'));
  // The video section lost its connection line and the session has none: one placeholder, session level.
  const placeholders = filtered.split('\r\n').filter((line) => line === 'c=IN IP4 0.0.0.0');
  assert.equal(placeholders.length, 2, 'the audio placeholder plus the repaired session placeholder');
});

test('filterSdp also filters a candidate-only body with no media section', () => {
  const body = crlf(['v=0', `a=${hostCandidate('10.1.2.3')}`, `a=${relayCandidate()}`]);
  const filtered = filterSdp(body, [ALLOWED_PUBLIC_IP]);
  assert.equal(filtered.includes('10.1.2.3'), false);
  assert.ok(filtered.includes(`a=${relayCandidate()}`));
  assert.ok(filtered.startsWith('v=0\r\n'), 'the body survives with its first line');
});

// -------------------------------------------------------------------------------------------------
// the inlined copy + module wiring
// -------------------------------------------------------------------------------------------------

test('WEBRTC_RULES_SOURCE is self-contained and behaves exactly like the module helpers', () => {
  // `new Function` evaluates the inlined IIFE with no module scope at all: any reference to a module
  // constant (the classic inlining bug) throws a ReferenceError here.
  const inlined = new Function(`return ${WEBRTC_RULES_SOURCE};`)();
  assert.equal(typeof inlined.filterSdp, 'function');
  assert.equal(typeof inlined.filterCandidate, 'function');
  assert.equal(typeof inlined.isBlockedIp, 'function');

  const addresses = ['10.0.0.5', '192.168.1.2', '127.0.0.1', '::1', 'fe80::1', 'fc00::1', 'abcd.local', ALLOWED_PUBLIC_IP];
  for (const address of addresses) {
    assert.equal(
      inlined.isBlockedIp(address, []),
      isBlockedIp(address, []),
      `inlined and module isBlockedIp must agree on ${address}`,
    );
  }

  const candidates = [
    hostCandidate('192.168.1.42'),
    hostCandidate('abcd.local'),
    srflxCandidate(ALLOWED_PUBLIC_IP),
    relayCandidate(),
    srflxCandidate(ALLOWED_PUBLIC_IP, '10.0.0.5'),
    '',
  ];
  for (const candidate of candidates) {
    assert.equal(
      inlined.filterCandidate(candidate, [ALLOWED_PUBLIC_IP]),
      filterCandidate(candidate, [ALLOWED_PUBLIC_IP]),
      `inlined and module filterCandidate must agree on ${JSON.stringify(candidate)}`,
    );
  }

  const sdp = leakyOffer();
  assert.equal(inlined.filterSdp(sdp, [ALLOWED_PUBLIC_IP]), filterSdp(sdp, [ALLOWED_PUBLIC_IP]));
});

test('WEBRTC_SHIELD_SOURCE is injectable and degrades without a browser WebRTC stack', () => {
  const install = new Function(`return ${WEBRTC_SHIELD_SOURCE};`)();
  assert.equal(typeof install, 'function');
  // Node has no RTCPeerConnection, so the shield must report why instead of throwing.
  const result = install(createInlinedRules(), [], null);
  assert.equal(result.applied, false);
  assert.equal(result.reason, 'no-rtcpeerconnection');
  assert.deepEqual(result.patched, []);

  const noRules = installWebrtcShield(null, [], null);
  assert.equal(noRules.applied, false);
  assert.equal(noRules.reason, 'no-rules', 'a missing rule set must be refused, not half-installed');
});

test('buildWebrtcSource emits executable statements wired to the kernel and the allow list', () => {
  const source = buildWebrtcSource({
    seed: 'test-seed',
    allowedPublicIps: [ALLOWED_PUBLIC_IP],
    flags: { webrtcShield: true },
  });
  assert.ok(source.includes('webrtcRules'), 'the rules object must be built');
  assert.ok(source.includes(ALLOWED_PUBLIC_IP), 'the allow list must cross into the page');
  assert.ok(source.includes('webrtcKernel'), 'the shield must reach the native-code helper');
  assert.equal(source.includes(';(function'), false, 'no statement may start with a stray semicolon');
  // It must be syntactically valid inside a function body (that is how the manager wraps it).
  assert.doesNotThrow(() => new Function('S', `var window = { __fbStealth: S };\n${source}`));

  const disabled = buildWebrtcSource({ seed: 'test-seed', flags: { webrtcShield: false } });
  assert.ok(disabled.includes('disabled'), 'fingerprint.webrtcShield=false must install nothing');

  const empty = buildWebrtcSource({ seed: 'test-seed' });
  assert.ok(empty.includes('[]'), 'a session without an allow list must send an empty array');
  assert.doesNotThrow(() => buildWebrtcSource(undefined));
});

test('the module registers under the manager contract with order 60', () => {
  assert.equal(webrtcModule.name, WEBRTC_MODULE_NAME);
  assert.equal(webrtcModule.name, 'webrtc');
  assert.equal(webrtcModule.order, WEBRTC_MODULE_ORDER);
  assert.equal(webrtcModule.order, 60);
  assert.equal(webrtcModule.label, 'webrtc', 'the applied() label is what stealth:check counts');
  assert.equal(typeof webrtcModule.buildSource, 'function');
  assert.deepEqual([...webrtcModule.requires], []);
  assert.ok(Object.isFrozen(webrtcModule));
});

/** The rule set as the page sees it (used above to exercise the injectable shield in Node). */
function createInlinedRules() {
  return new Function(`return ${WEBRTC_RULES_SOURCE};`)();
}

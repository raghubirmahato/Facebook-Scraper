/**
 * WebRTC public-IP shield — stealth module `webrtc` (order 60, contract C2).
 *
 * The problem this closes
 * -----------------------
 * WebRTC is the one browser API that tells a page its own **network topology** without asking, and
 * it does it below every proxy:
 *
 * 1. **Host candidates** carry the machine's real interface addresses (`192.168.1.5`, `10.0.0.7`,
 *    `169.254.x.x`) or an mDNS name (`abcd-1234.local`) that resolves only on the same LAN. A proxy
 *    makes `fetch()` egress somewhere else, but STUN/UDP still leaves from the operator's NIC.
 * 2. **Server-reflexive (srflx) candidates** reveal the *egress* IP, and their `raddr`/`rport`
 *    extension repeats the local address that produced the mapping.
 * 3. **SDP** repeats all of it: `a=candidate:` lines for every gathered candidate, `c=` connection
 *    lines for the media section, and the `o=` origin address (Chromium writes `IN IP4 127.0.0.1`).
 *
 * A fingerprinting script that finds a private address or an mDNS name in `pc.localDescription`
 * knows the session is not what the UA/proxy claims, so this module is the counterpart of the
 * canvas/audio/WebGL noise: it keeps the *observable* SDP and candidate surface consistent with the
 * advertised public egress.
 *
 * Policy (fail closed)
 * --------------------
 * Blocked outright, whether or not they appear in `allowedPublicIps`:
 * | range | why |
 * |---|---|
 * | `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` | RFC 1918 private |
 * | `169.254.0.0/16`, `fe80::/10` | link-local |
 * | `127.0.0.0/8`, `::1` | loopback |
 * | `0.0.0.0/8`, `::` | "this network" / unspecified |
 * | `100.64.0.0/10` | carrier-grade NAT shared space |
 * | `224.0.0.0/4`, `240.0.0.0/4` | multicast, reserved, broadcast |
 * | `fc00::/7`, `fec0::/10` | unique-local, deprecated site-local |
 * | `ff00::/8` | IPv6 multicast |
 * | any hostname (`.local` mDNS, DNS name, garbage, empty) | not an IP we can vouch for |
 *
 * `::ffff:a.b.c.d` and the deprecated `::a.b.c.d` forms are classified as the IPv4 address they
 * embed, so a mapped private address cannot slip through.
 *
 * Then, **when `allowedPublicIps` is non-empty**, any public address that is not in that list is
 * blocked too: the operator declares the egress IPs the proxy may legitimately present, and anything
 * else is a leak (a direct route, a second uplink, a TURN server we did not choose). With an empty
 * list, public srflx/relay candidates pass untouched — that is the default for a single-proxy setup.
 * The unspecified address (`0.0.0.0`, `::`) is never treated as a *leak* in SDP `c=`/`o=`/`raddr`
 * positions: it is the standard "no address here" placeholder Chromium itself writes, so scrubbing
 * it would only corrupt valid SDP.
 *
 * What is patched (all on `RTCPeerConnection.prototype`, once)
 * ------------------------------------------------------------
 * - `addEventListener('icecandidate', …)`, `removeEventListener(…)` — the listener is wrapped and
 *   events whose candidate is blocked are **not delivered** (identity, `once`, capture and
 *   `removeEventListener` semantics are preserved).
 * - the `onicecandidate` accessor — the assigned handler is stored behind a filtered listener, the
 *   getter returns exactly the assigned function (or `null`), and `this` inside the handler is the
 *   connection, like the native attribute. This matters because the native handler slot cannot be
 *   intercepted: whoever writes `pc.onicecandidate = fn` would otherwise bypass the shield.
 * - `createOffer` / `createAnswer` / `setLocalDescription` — resolved descriptions are rewritten
 *   through {@link filterSdp}; rejections and argument counts are untouched. The rewrite keeps the
 *   **class** the page was handed: Blink resolves `createOffer()` with a plain `{sdp, type}`
 *   dictionary while `pc.localDescription` is a real `RTCSessionDescription`, and a shape change
 *   would be its own fingerprint.
 * - `localDescription`, `currentLocalDescription`, `pendingLocalDescription` — the getters return a
 *   filtered description, because SDP keeps growing while candidates trickle in.
 * - `window.RTCPeerConnection` and `window.webkitRTCPeerConnection` (identical in Chromium) — a
 *   `Proxy` whose `construct` trap returns the genuine instance. No per-instance proxy is used on
 *   purpose: WebIDL brand checks reject a proxy as `this` ("Illegal invocation"), so instances stay
 *   untouched and only the prototype is patched. `instanceof`, the prototype identity, the static
 *   `generateCertificate()`, the instance `getStats()` and `constructor === RTCPeerConnection` all
 *   keep working, and every patched function reports `[native code]` through the kernel's
 *   `hideSource()` registry.
 *
 * The filtering decisions themselves come from three pure helpers — `isBlockedIp`,
 * `filterCandidate`, `filterSdp` (plus their parsing primitives) — which are written once in this
 * file, exported for unit testing and **inlined into the page by `.toString()`**
 * ({@link WEBRTC_RULES_SOURCE}), so the tested code and the injected code cannot drift apart. The
 * shield itself ({@link installWebrtcShield}) is inlined the same way and takes the rule set, the
 * allow list and the in-page kernel as its only arguments.
 *
 * Residual risk (documented, not solved here)
 * ------------------------------------------
 * - TURN/STUN traffic still leaves the host on UDP; the shield hides addresses from *page script*,
 *   not from the network path. Bind a TURN server (or transparent proxy) to control the egress for
 *   real media.
 * - `pc.getStats()` may still contain `local-candidate` entries on some builds; they are not
 *   rewritten, because a stats report is a `Map`-like object that applications iterate and rewrite
 *   risk is higher than the leak.
 * - ICE `ufrag`/`pwd` and the DTLS fingerprint remain unique per session, exactly as in any real
 *   browser.
 */

import { isPlainObject } from '../config.js';

/** Module name (must match the manager registry and `builtin` file name). */
export const WEBRTC_MODULE_NAME = 'webrtc';

/** Execution order for the manager (contract C2: webrtc runs last, at 60). */
export const WEBRTC_MODULE_ORDER = 60;

/**
 * Managed SDP candidate attribute name. Also accepted without the `a=` prefix, because
 * `RTCIceCandidate.candidate` carries the bare `candidate:…` string.
 */
export const CANDIDATE_PREFIX = 'candidate:';

// =================================================================================================
// pure rules — the single implementation that is both unit tested and injected
// =================================================================================================

/**
 * Trim any value into a string. Non-strings are stringified so a numeric config entry cannot throw.
 *
 * @param {unknown} value
 * @returns {string}
 */
function trimText(value) {
  if (typeof value === 'string') return value.trim();
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

/**
 * Parse a dotted-quad IPv4 address. Leading zeros are accepted and normalised, anything else
 * (short form, octal, hex) is rejected: a candidate address must be unambiguous to be trusted.
 *
 * @param {unknown} text
 * @returns {{ version: 4, octets: number[], text: string, canonical: string } | null}
 */
function parseIpv4(text) {
  const input = trimText(text);
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(input);
  if (!match) return null;
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
  for (let index = 0; index < octets.length; index += 1) {
    const value = octets[index];
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
  }
  const canonical = octets.join('.');
  return { version: 4, octets, text: canonical, canonical };
}

/**
 * Parse an IPv6 address into eight hextets.
 *
 * Supports `::` compression, a trailing embedded IPv4 (`::ffff:192.168.1.5`, `::192.168.1.5`),
 * brackets and a zone id (`fe80::1%eth0` → `fe80::1`). The embedded IPv4 form is reported through
 * `mapped` so the caller can classify it as IPv4.
 *
 * @param {unknown} text
 * @returns {{ version: 6, hextets: number[], canonical: string, mapped: number[] | null } | null}
 */
function parseIpv6(text) {
  let input = trimText(text).toLowerCase();
  if (input === '') return null;
  if (input.charAt(0) === '[' && input.charAt(input.length - 1) === ']') input = input.slice(1, -1);
  const zoneIndex = input.indexOf('%');
  if (zoneIndex !== -1) input = input.slice(0, zoneIndex);
  if (input.indexOf(':') === -1) return null;

  function expandGroups(segment) {
    if (segment === '') return [];
    const groups = segment.split(':');
    const out = [];
    for (let index = 0; index < groups.length; index += 1) {
      const group = groups[index];
      if (group === '') return null;
      if (group.indexOf('.') !== -1) {
        if (index !== groups.length - 1) return null;
        const embedded = parseIpv4(group);
        if (!embedded) return null;
        out.push((embedded.octets[0] << 8) | embedded.octets[1], (embedded.octets[2] << 8) | embedded.octets[3]);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
      out.push(parseInt(group, 16));
    }
    return out;
  }

  const halves = input.split('::');
  if (halves.length > 2) return null;
  const head = expandGroups(halves[0]);
  if (!head) return null;
  let hextets;
  if (halves.length === 2) {
    const tail = expandGroups(halves[1]);
    if (!tail) return null;
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null;
    hextets = head.concat(new Array(missing).fill(0), tail);
  } else {
    hextets = head;
  }
  if (hextets.length !== 8) return null;
  for (let index = 0; index < hextets.length; index += 1) {
    const value = hextets[index];
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) return null;
  }

  let mapped = null;
  let zeroPrefix = true;
  for (let index = 0; index < 5; index += 1) {
    if (hextets[index] !== 0) {
      zeroPrefix = false;
      break;
    }
  }
  if (zeroPrefix && hextets[5] === 0xffff) {
    mapped = [(hextets[6] >> 8) & 0xff, hextets[6] & 0xff, (hextets[7] >> 8) & 0xff, hextets[7] & 0xff];
  } else if (zeroPrefix && hextets[5] === 0 && hextets[6] !== 0) {
    // Deprecated IPv4-compatible form, `::a.b.c.d`. `hextets[6] !== 0` keeps the plain IPv6
    // addresses `::1` (loopback) and `::` (unspecified) out of the embedded-IPv4 branch.
    mapped = [(hextets[6] >> 8) & 0xff, hextets[6] & 0xff, (hextets[7] >> 8) & 0xff, hextets[7] & 0xff];
  }

  const canonical = hextets.map((value) => value.toString(16).padStart(4, '0')).join(':');
  return { version: 6, hextets, canonical, mapped };
}

/**
 * Parse any IPv4/IPv6 textual address into a comparable form.
 *
 * IPv4-mapped IPv6 is returned as plain IPv4 with the same canonical key, so `::ffff:203.0.113.10`
 * matches an allow-list entry of `203.0.113.10` — and a mapped private address is classified as the
 * private IPv4 address it is.
 *
 * @param {unknown} value
 * @returns {{ version: 4|6, canonical: string, octets?: number[], hextets?: number[],
 *   text?: string, mapped?: number[] | null } | null}
 */
function parseIpAddress(value) {
  const text = trimText(value);
  if (text === '') return null;
  const asV4 = parseIpv4(text);
  if (asV4) return asV4;
  const asV6 = parseIpv6(text);
  if (!asV6) return null;
  if (asV6.mapped) {
    const canonical = asV6.mapped.join('.');
    return { version: 4, octets: asV6.mapped, text: canonical, canonical, mapped: asV6.mapped };
  }
  return asV6;
}

/**
 * IPv4 ranges that are never a usable public identity (see the module table).
 *
 * @param {number[]} octets
 * @returns {boolean}
 */
function ipv4RangeIsBlocked(octets) {
  const first = octets[0];
  const second = octets[1];
  if (first === 0) return true; // 0.0.0.0/8 "this network"
  if (first === 10) return true; // 10.0.0.0/8 private
  if (first === 127) return true; // 127.0.0.0/8 loopback
  if (first === 100 && second >= 64 && second <= 127) return true; // 100.64.0.0/10 CGNAT
  if (first === 169 && second === 254) return true; // 169.254.0.0/16 link-local
  if (first === 172 && second >= 16 && second <= 31) return true; // 172.16.0.0/12 private
  if (first === 192 && second === 168) return true; // 192.168.0.0/16 private
  if (first >= 224) return true; // multicast, reserved, broadcast
  return false;
}

/**
 * IPv6 prefixes that are never a usable public identity.
 *
 * @param {number[]} hextets
 * @returns {boolean}
 */
function ipv6RangeIsBlocked(hextets) {
  const first = hextets[0];
  let allZero = true;
  for (let index = 0; index < hextets.length; index += 1) {
    if (hextets[index] !== 0) {
      allZero = false;
      break;
    }
  }
  if (allZero) return true; // ::
  let onlyLast = true;
  for (let index = 0; index < 7; index += 1) {
    if (hextets[index] !== 0) {
      onlyLast = false;
      break;
    }
  }
  if (onlyLast && hextets[7] === 1) return true; // ::1 loopback
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((first & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

/**
 * True for the "no address here" values (`0.0.0.0`, `::`), which SDP uses as a placeholder and
 * which therefore must not be treated as a leak.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function isUnspecifiedIp(value) {
  const parsed = parseIpAddress(value);
  if (!parsed) return false;
  const parts = parsed.version === 4 ? parsed.octets : parsed.hextets;
  for (let index = 0; index < parts.length; index += 1) {
    if (parts[index] !== 0) return false;
  }
  return true;
}

/**
 * Normalise an `allowedPublicIps` value into canonical address keys.
 *
 * @param {unknown} list array (or single string) of IPv4/IPv6 addresses
 * @returns {string[]}
 */
function normalizeAllowedIps(list) {
  const values = typeof list === 'string' ? [list] : list && typeof list.length === 'number' ? list : [];
  const out = [];
  for (let index = 0; index < values.length; index += 1) {
    const parsed = parseIpAddress(values[index]);
    if (parsed && out.indexOf(parsed.canonical) === -1) out.push(parsed.canonical);
  }
  return out;
}

/**
 * The shield's central question: must this address be hidden from page script?
 *
 * Order matters and is deliberate — private/reserved/mDNS is **always** blocked, an
 * `allowedPublicIps` entry cannot whitelist a LAN address; the allow list only narrows which *public*
 * addresses may appear.
 *
 * @param {string} ip address, candidate address token, or hostname
 * @param {string[]|string} [allowedPublicIps] operator-declared public egress addresses
 * @returns {boolean} true when the address must be dropped
 */
function isBlockedIp(ip, allowedPublicIps) {
  const parsed = parseIpAddress(ip);
  if (!parsed) return true; // mDNS name, DNS name, empty or garbage: fail closed
  if (parsed.version === 4) {
    if (ipv4RangeIsBlocked(parsed.octets)) return true;
  } else if (ipv6RangeIsBlocked(parsed.hextets)) {
    return true;
  }
  const allow = normalizeAllowedIps(allowedPublicIps);
  if (allow.length === 0) return false;
  return allow.indexOf(parsed.canonical) === -1;
}

/**
 * Like {@link isBlockedIp}, but a leak test: the unspecified placeholder address is not a leak.
 * Used for SDP `c=`/`o=` addresses and for a candidate's `raddr`.
 *
 * @param {string} ip
 * @param {string[]|string} [allowedPublicIps]
 * @returns {boolean}
 */
function isLeakyIp(ip, allowedPublicIps) {
  if (isUnspecifiedIp(ip)) return false;
  return isBlockedIp(ip, allowedPublicIps);
}

/**
 * Parse an ICE candidate attribute (`candidate:…` or `a=candidate:…`) into its fields.
 *
 * Grammar (RFC 5245 §15.1):
 * `candidate:<foundation> <component-id> <transport> <priority> <connection-address> <port> typ
 * <cand-type> *(SP name SP value)`.
 *
 * @param {unknown} line
 * @returns {{ foundation: string, component: string, transport: string, priority: string,
 *   address: string, port: string, type: string, relatedAddress: string|null,
 *   relatedPort: string|null, raw: string } | null}
 */
function parseCandidateLine(line) {
  const text = trimText(line);
  if (text === '') return null;
  const prefixed = text.indexOf('a=') === 0 || text.indexOf('A=') === 0 ? text.slice(2) : text;
  // The literal is repeated instead of using a module constant on purpose: this function is inlined
  // into the page through `.toString()`, where module scope does not exist.
  if (prefixed.slice(0, 10).toLowerCase() !== 'candidate:') return null;
  const fields = prefixed.slice(10).split(/\s+/);
  if (fields.length < 8) return null;
  const entry = {
    foundation: fields[0],
    component: fields[1],
    transport: fields[2],
    priority: fields[3],
    address: fields[4],
    port: fields[5],
    type: '',
    relatedAddress: null,
    relatedPort: null,
    raw: text,
  };
  for (let index = 6; index + 1 < fields.length; index += 2) {
    const key = fields[index];
    const value = fields[index + 1];
    if (key === 'typ') entry.type = value;
    else if (key === 'raddr') entry.relatedAddress = value;
    else if (key === 'rport') entry.relatedPort = value;
  }
  return entry;
}

/**
 * Decide whether one candidate line must be dropped.
 *
 * A candidate is dropped when its own address is blocked, or when its `raddr` (the related address
 * that produced an srflx/relay mapping) leaks a private/mDNS/disallowed address — the `raddr` is part
 * of the same on-the-wire line, so deleting the line is the only way to remove it. The placeholder
 * `raddr 0.0.0.0` that Chromium writes for srflx is not a leak and keeps the candidate alive.
 *
 * @param {string} line `candidate:…` or `a=candidate:…`
 * @param {string[]|string} [allowedPublicIps]
 * @returns {boolean}
 */
function candidateLineIsBlocked(line, allowedPublicIps) {
  const entry = parseCandidateLine(line);
  if (!entry) return true; // unparseable candidate attribute: fail closed
  if (isBlockedIp(entry.address, allowedPublicIps)) return true;
  if (entry.relatedAddress !== null && isLeakyIp(entry.relatedAddress, allowedPublicIps)) return true;
  return false;
}

/**
 * Filter one ICE candidate.
 *
 * @param {string|{ candidate: string }} candidate a candidate attribute string, or an
 *   `RTCIceCandidate`-like object (the object is returned unchanged when it survives)
 * @param {string[]|string} [allowedPublicIps]
 * @returns {string|{ candidate: string }|null} the input when it may be exposed, `null` when dropped.
 *   An empty string ("end of candidates") is returned unchanged.
 */
function filterCandidate(candidate, allowedPublicIps) {
  if (typeof candidate === 'string') {
    if (candidate.trim() === '') return candidate;
    return candidateLineIsBlocked(candidate, allowedPublicIps) ? null : candidate;
  }
  if (candidate && typeof candidate === 'object' && typeof candidate.candidate === 'string') {
    return filterCandidate(candidate.candidate, allowedPublicIps) === null ? null : candidate;
  }
  return null;
}

/**
 * True for an SDP line that carries a candidate attribute.
 *
 * @param {string} line
 * @returns {boolean}
 */
function isSdpCandidateLine(line) {
  return /^\s*a=candidate:/i.test(typeof line === 'string' ? line : '');
}

/**
 * Split an SDP body into lines while remembering each line's exact terminator, so a filter that
 * changes nothing returns a byte-identical string and a filter that drops a line keeps CRLF/LF
 * placement intact.
 *
 * @param {string} sdp
 * @returns {{ line: string, eol: string }[]}
 */
function splitSdpLines(sdp) {
  const parts = [];
  if (typeof sdp !== 'string' || sdp === '') return parts;
  if (sdp.indexOf('\n') === -1) {
    // A lone-CR body (or a single line) still has to survive round trips.
    const crLines = sdp.split('\r');
    for (let index = 0; index < crLines.length; index += 1) {
      const isLast = index === crLines.length - 1;
      if (isLast && crLines[index] === '') break;
      parts.push({ line: crLines[index], eol: isLast ? '' : '\r' });
    }
    return parts;
  }
  let index = 0;
  while (index < sdp.length) {
    const newlineIndex = sdp.indexOf('\n', index);
    if (newlineIndex === -1) {
      parts.push({ line: sdp.slice(index), eol: '' });
      break;
    }
    let line = sdp.slice(index, newlineIndex);
    let eol = '\n';
    if (line.charAt(line.length - 1) === '\r') {
      line = line.slice(0, -1);
      eol = '\r\n';
    }
    parts.push({ line, eol });
    index = newlineIndex + 1;
  }
  return parts;
}

/**
 * Parse an SDP `c=` connection line.
 *
 * @param {string} line
 * @returns {{ netType: string, family: string, address: string } | null}
 */
function parseSdpConnectionLine(line) {
  const match = /^\s*c=\s*(\S+)\s+(\S+)\s+(\S+)/i.exec(typeof line === 'string' ? line : '');
  if (!match) return null;
  return { netType: match[1], family: match[2].toUpperCase(), address: match[3].split('/')[0] };
}

/**
 * Parse an SDP `o=` origin line (the address is the sixth token, after `o=`, id, version, net type,
 * and address family).
 *
 * @param {string} line
 * @returns {{ family: string, address: string } | null}
 */
function parseSdpOriginLine(line) {
  const match = /^\s*o=\s*(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)/i.exec(typeof line === 'string' ? line : '');
  if (!match) return null;
  return { family: match[5].toUpperCase(), address: match[6] };
}

/**
 * Replace the address token of an SDP `c=` connection line, keeping the rest byte-identical.
 *
 * @param {string} line
 * @param {string} replacement
 * @returns {string}
 */
function replaceSdpConnectionAddress(line, replacement) {
  const match = /^(\s*c=\s*\S+\s+\S+\s+)(\S+)([\s\S]*)$/i.exec(typeof line === 'string' ? line : '');
  if (!match) return line;
  return match[1] + replacement + match[3];
}

/**
 * Replace the address token of an SDP `o=` origin line (`o=<user> <id> <version> <net> <family>
 * <address>`), keeping the rest byte-identical.
 *
 * @param {string} line
 * @param {string} replacement
 * @returns {string}
 */
function replaceSdpOriginAddress(line, replacement) {
  const match = /^(\s*o=\s*\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+)(\S+)([\s\S]*)$/i.exec(typeof line === 'string' ? line : '');
  if (!match) return line;
  return match[1] + replacement + match[3];
}

/** @param {string} family @returns {boolean} */
function isIpv6Family(family) {
  const text = typeof family === 'string' ? family.toUpperCase() : '';
  return text === 'IP6' || text === 'IPV6';
}

/**
 * Filter one SDP body.
 *
 * Removes every `a=candidate:` line whose candidate is blocked (see
 * {@link candidateLineIsBlocked}), scrubs a blocked `c=` connection address and a blocked `o=` origin
 * address, and repairs the structure when a media section loses the connection line it inherited:
 * the shield never emits an SDP that a remote peer cannot parse.
 *
 * @param {string} sdp
 * @param {string[]|string} [allowedPublicIps]
 * @returns {string} the filtered SDP; **the identical string** when nothing needed filtering
 */
function filterSdp(sdp, allowedPublicIps) {
  if (typeof sdp !== 'string' || sdp === '') return sdp;
  const allow = normalizeAllowedIps(allowedPublicIps);
  const parts = splitSdpLines(sdp);
  if (parts.length === 0) return sdp;

  let defaultEol = '\r\n';
  for (let index = 0; index < parts.length; index += 1) {
    if (parts[index].eol !== '') {
      defaultEol = parts[index].eol;
      break;
    }
  }

  const sessionLines = [];
  const sections = [];
  let current = null;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (/^\s*m=/i.test(part.line)) {
      current = { lines: [] };
      sections.push(current);
    }
    if (current) current.lines.push(part);
    else sessionLines.push(part);
  }
  const hasMediaSections = sections.length > 0;

  let changed = false;
  const droppedFamilies = [];
  const outSession = [];
  let sessionHasConnection = false;
  for (let index = 0; index < sessionLines.length; index += 1) {
    const part = sessionLines[index];
    if (isSdpCandidateLine(part.line)) {
      if (filterCandidate(part.line.replace(/^\s*a=/i, ''), allow) === null) {
        changed = true;
        continue;
      }
      outSession.push(part);
      continue;
    }
    const connection = parseSdpConnectionLine(part.line);
    if (connection) {
      if (isLeakyIp(connection.address, allow)) {
        changed = true;
        droppedFamilies.push(connection.family);
        continue;
      }
      sessionHasConnection = true;
      outSession.push(part);
      continue;
    }
    const origin = parseSdpOriginLine(part.line);
    if (origin && isLeakyIp(origin.address, allow)) {
      outSession.push({ line: replaceSdpOriginAddress(part.line, isIpv6Family(origin.family) ? '::' : '0.0.0.0'), eol: part.eol });
      changed = true;
      continue;
    }
    outSession.push(part);
  }

  const outSections = [];
  for (let sectionIndex = 0; sectionIndex < sections.length; sectionIndex += 1) {
    const section = sections[sectionIndex];
    const lines = [];
    let hasConnection = false;
    for (let index = 0; index < section.lines.length; index += 1) {
      const part = section.lines[index];
      if (isSdpCandidateLine(part.line)) {
        if (filterCandidate(part.line.replace(/^\s*a=/i, ''), allow) === null) {
          changed = true;
          continue;
        }
        lines.push(part);
        continue;
      }
      const connection = parseSdpConnectionLine(part.line);
      if (connection) {
        if (isLeakyIp(connection.address, allow)) {
          changed = true;
          droppedFamilies.push(connection.family);
          continue;
        }
        hasConnection = true;
        lines.push(part);
        continue;
      }
      lines.push(part);
    }
    outSections.push({ lines, hasConnection });
  }

  if (!changed) return sdp;

  const finalSession = outSession;
  let needsSessionConnection = false;
  if (hasMediaSections && !sessionHasConnection) {
    // Every media section needs a connection line, its own or one inherited from the session
    // description; a section that lost a blocked line of its own would otherwise inherit nothing.
    for (let index = 0; index < outSections.length; index += 1) {
      if (!outSections[index].hasConnection) {
        needsSessionConnection = true;
        break;
      }
    }
  }
  if (needsSessionConnection) {
    // A media section without a connection line is invalid SDP: restore the placeholder address.
    let useIpv6 = false;
    for (let index = 0; index < droppedFamilies.length; index += 1) {
      if (isIpv6Family(droppedFamilies[index])) useIpv6 = true;
    }
    finalSession.push({ line: `c=IN ${useIpv6 ? 'IP6' : 'IP4'} ${useIpv6 ? '::' : '0.0.0.0'}`, eol: defaultEol });
  }

  const chunks = [];
  for (let index = 0; index < finalSession.length; index += 1) chunks.push(finalSession[index].line + finalSession[index].eol);
  for (let sectionIndex = 0; sectionIndex < outSections.length; sectionIndex += 1) {
    const lines = outSections[sectionIndex].lines;
    for (let index = 0; index < lines.length; index += 1) chunks.push(lines[index].line + lines[index].eol);
  }
  return chunks.join('');
}

/**
 * Every rule function, in dependency order. Their `.toString()` sources are concatenated into one
 * in-page IIFE by {@link WEBRTC_RULES_SOURCE}, so the page runs exactly the code the unit tests run.
 */
const RULE_IMPLEMENTATIONS = Object.freeze([
  trimText,
  parseIpv4,
  parseIpv6,
  parseIpAddress,
  ipv4RangeIsBlocked,
  ipv6RangeIsBlocked,
  isUnspecifiedIp,
  normalizeAllowedIps,
  isBlockedIp,
  isLeakyIp,
  parseCandidateLine,
  candidateLineIsBlocked,
  filterCandidate,
  isSdpCandidateLine,
  splitSdpLines,
  parseSdpConnectionLine,
  parseSdpOriginLine,
  replaceSdpConnectionAddress,
  replaceSdpOriginAddress,
  isIpv6Family,
  filterSdp,
]);

/** What the inlined IIFE returns; the page-side shield consumes exactly this surface. */
const RULE_EXPORTS = Object.freeze([
  'isBlockedIp',
  'isLeakyIp',
  'filterCandidate',
  'filterSdp',
  'parseCandidateLine',
  'parseIpAddress',
  'normalizeAllowedIps',
  'isUnspecifiedIp',
]);

/**
 * The complete rule set as assignable JavaScript source (`(function(){…})()`), built once at module
 * load from the real function sources — this is the "built once and inlined through `.toString()`"
 * half of the module contract.
 *
 * @type {string}
 */
export const WEBRTC_RULES_SOURCE = [
  '(function () {',
  ...RULE_IMPLEMENTATIONS.map((fn) => fn.toString()),
  `return { ${RULE_EXPORTS.map((name) => `${name}: ${name}`).join(', ')} };`,
  '})()',
].join('\n');

/**
 * A rule set equivalent to the inlined one, for Node-side callers that want the whole object.
 * @returns {{ isBlockedIp: Function, isLeakyIp: Function, filterCandidate: Function, filterSdp: Function }}
 */
export function createWebrtcRules() {
  return {
    isBlockedIp,
    isLeakyIp,
    filterCandidate,
    filterSdp,
    parseCandidateLine,
    parseIpAddress,
    normalizeAllowedIps,
    isUnspecifiedIp,
  };
}

// =================================================================================================
// page-side shield
// =================================================================================================

/**
 * Install the shield in a page. Self-contained by contract: only its source text travels into the
 * page (`installWebrtcShield.toString()`), so it must not reference anything outside its own body
 * except its arguments and browser globals.
 *
 * Design note: the *prototype* is patched, not each instance, and the constructor is a `Proxy` whose
 * `construct` trap hands back the genuine object. Proxying instances would break every WebIDL brand
 * check ("Illegal invocation") the moment native code received the proxy as `this`. With the
 * prototype approach every instance — including ones created before the shield ran — is covered,
 * `pc instanceof RTCPeerConnection` and `pc.constructor === RTCPeerConnection` hold, and the static
 * `generateCertificate()` is untouched.
 *
 * @param {{ filterCandidate: Function, filterSdp: Function }} rules from
 *   {@link createWebrtcRules} / the inlined rule set
 * @param {string[]} [allowedPublicIps]
 * @param {{ hideSource?: Function, error?: Function } | null} [kernel] the in-page stealth kernel
 * @returns {{ applied: boolean, reason: string, patched: string[], droppedCandidates: number,
 *   allowedIpCount: number }}
 */
function installWebrtcShield(rules, allowedPublicIps, kernel) {
  'use strict';

  const report = {
    applied: false,
    reason: '',
    patched: [],
    droppedCandidates: 0,
    allowedIpCount: 0,
  };
  const root = typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : null;
  if (!root) {
    report.reason = 'no-window';
    return report;
  }
  if (
    !rules ||
    typeof rules !== 'object' ||
    typeof rules.filterCandidate !== 'function' ||
    typeof rules.filterSdp !== 'function'
  ) {
    report.reason = 'no-rules';
    return report;
  }
  const allow = Array.isArray(allowedPublicIps) ? allowedPublicIps.slice(0) : [];
  report.allowedIpCount = allow.length;
  const stealth = kernel && typeof kernel === 'object' ? kernel : null;

  function hide(fn, name) {
    if (typeof fn === 'function' && stealth && typeof stealth.hideSource === 'function') {
      try {
        stealth.hideSource(fn, typeof name === 'string' ? name : '');
      } catch (error) {
        /* a hideable function is best effort: the patch still works, only its source looks odd */
      }
    }
    return fn;
  }

  function note(label, error) {
    if (stealth && typeof stealth.error === 'function') {
      try {
        stealth.error(label, error);
      } catch (ignored) {
        /* nothing left to report to */
      }
    }
  }

  function safely(label, fn) {
    try {
      return fn();
    } catch (error) {
      note(label, error);
      return false;
    }
  }

  const CONSTRUCTOR_NAMES = ['RTCPeerConnection', 'webkitRTCPeerConnection'];
  let original = null;
  let originalName = '';
  for (let index = 0; index < CONSTRUCTOR_NAMES.length; index += 1) {
    let value;
    try {
      value = root[CONSTRUCTOR_NAMES[index]];
    } catch (error) {
      value = null;
    }
    if (typeof value === 'function') {
      original = value;
      originalName = CONSTRUCTOR_NAMES[index];
      break;
    }
  }
  if (!original) {
    // No WebRTC support (an old/embedded browser): nothing to shield, and nothing to break.
    report.reason = 'no-rtcpeerconnection';
    return report;
  }
  const proto = original.prototype;
  if (!proto || typeof proto !== 'object') {
    report.reason = 'no-prototype';
    return report;
  }

  function defineMethod(target, name, value) {
    const previous = Object.getOwnPropertyDescriptor(target, name);
    Object.defineProperty(target, name, {
      value: hide(value, name),
      writable: true,
      enumerable: previous ? !!previous.enumerable : true,
      configurable: true,
    });
    return previous && typeof previous.value === 'function' ? previous.value : null;
  }

  function defineAccessor(target, name, getter, setter) {
    const previous = Object.getOwnPropertyDescriptor(target, name);
    Object.defineProperty(target, name, {
      get: hide(getter, 'get ' + name),
      set: setter ? hide(setter, 'set ' + name) : undefined,
      enumerable: previous ? !!previous.enumerable : true,
      configurable: true,
    });
    return previous || null;
  }

  // --- candidate events -------------------------------------------------------
  // Records are kept per connection in a WeakMap, so a page that opens and drops connections without
  // ever calling removeEventListener cannot pin them (and their media internals) in memory — which
  // matters for a 24/7 daemon page. The flat array is the fallback for engines without WeakMap.
  const targetRecords = typeof WeakMap === 'function' ? new WeakMap() : null;
  const fallbackRecords = [];

  function recordsFor(target, create) {
    if (!targetRecords) return fallbackRecords;
    let list = targetRecords.get(target);
    if (list) return list;
    if (!create) return null;
    list = [];
    targetRecords.set(target, list);
    return list;
  }

  function pushRecord(record) {
    recordsFor(record.target, true).push(record);
    return record;
  }

  function removeRecord(record) {
    const list = recordsFor(record.target, false);
    if (!list) return false;
    const index = list.indexOf(record);
    if (index === -1) return false;
    list.splice(index, 1);
    return true;
  }

  function findRecord(target, listener, capture) {
    const list = recordsFor(target, false);
    if (!list) return null;
    for (let index = 0; index < list.length; index += 1) {
      const record = list[index];
      if (record.listener === listener && record.capture === capture) return record;
    }
    return null;
  }

  function findHandlerRecord(target) {
    const list = recordsFor(target, false);
    if (!list) return null;
    for (let index = 0; index < list.length; index += 1) {
      if (list[index].internal) return list[index];
    }
    return null;
  }

  function normalizeCapture(options) {
    if (typeof options === 'boolean') return options;
    if (options && typeof options === 'object') return !!options.capture;
    return false;
  }

  function candidateIsDropped(value) {
    if (value === null || value === undefined) return false;
    let text = '';
    if (typeof value === 'string') text = value;
    else if (typeof value.candidate === 'string') text = value.candidate;
    if (text === '') return false;
    try {
      return rules.filterCandidate(text, allow) === null;
    } catch (error) {
      note('webrtc', error);
      return false;
    }
  }

  function filterIceEvent(event) {
    if (!event || typeof event !== 'object') return event;
    let candidate;
    try {
      candidate = event.candidate;
    } catch (error) {
      return event;
    }
    // `null` is the end-of-candidates signal: always delivered, otherwise gathering never "finishes".
    if (candidate === null || candidate === undefined) return event;
    if (candidateIsDropped(candidate)) {
      report.droppedCandidates += 1;
      return null;
    }
    return event;
  }

  function createFilteredListener(record) {
    const listener = record.listener;
    const wrapper = function (event) {
      // `{ once: true }` removes the native registration after the first dispatch whether or not the
      // event is forwarded, so our bookkeeping has to drop the record first — otherwise a later
      // addEventListener() with the same function would be mistaken for a duplicate.
      if (record.once) removeRecord(record);
      const filtered = filterIceEvent(event);
      if (filtered === null) return undefined;
      if (typeof listener === 'function') return listener.call(this, filtered);
      if (listener && typeof listener.handleEvent === 'function') return listener.handleEvent(filtered);
      return undefined;
    };
    return wrapper;
  }

  const nativeAdd = proto.addEventListener;
  const nativeRemove = proto.removeEventListener;
  if (typeof nativeAdd !== 'function' || typeof nativeRemove !== 'function') {
    report.reason = 'no-addeventlistener';
    return report;
  }

  safely('webrtc', () => {
    defineMethod(proto, 'addEventListener', function addEventListener(type, listener, options) {
      const name = typeof type === 'string' ? type : String(type);
      const usable =
        listener && (typeof listener === 'function' || typeof listener.handleEvent === 'function');
      if (name === 'icecandidate' && usable) {
        const capture = normalizeCapture(options);
        const existing = findRecord(this, listener, capture);
        if (existing) return undefined; // native semantics: a duplicate registration is ignored
        const record = {
          target: this,
          listener,
          capture,
          once: !!(options && typeof options === 'object' && options.once),
          internal: false,
          wrapper: null,
        };
        record.wrapper = createFilteredListener(record);
        pushRecord(record);
        return nativeAdd.call(this, type, record.wrapper, options);
      }
      return nativeAdd.call(this, type, listener, options);
    });
    report.patched.push('addEventListener');
    return true;
  });

  safely('webrtc', () => {
    defineMethod(proto, 'removeEventListener', function removeEventListener(type, listener, options) {
      const name = typeof type === 'string' ? type : String(type);
      if (name === 'icecandidate') {
        const record = findRecord(this, listener, normalizeCapture(options));
        // An `onicecandidate` handler is a separate registration natively; never removed here.
        if (record && !record.internal) {
          removeRecord(record);
          return nativeRemove.call(this, type, record.wrapper, options);
        }
      }
      return nativeRemove.call(this, type, listener, options);
    });
    report.patched.push('removeEventListener');
    return true;
  });

  safely('webrtc', () => {
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'onicecandidate');
    if (!descriptor || typeof descriptor.get !== 'function' || typeof descriptor.set !== 'function') return false;
    defineAccessor(
      proto,
      'onicecandidate',
      function () {
        const record = findHandlerRecord(this);
        return record ? record.listener : null;
      },
      function (value) {
        const target = this;
        const existing = findHandlerRecord(target);
        if (existing) {
          removeRecord(existing);
          try {
            nativeRemove.call(target, 'icecandidate', existing.wrapper, false);
          } catch (error) {
            note('webrtc', error);
          }
        }
        if (typeof value !== 'function') return;
        const record = {
          target,
          listener: value,
          capture: false,
          once: false,
          internal: true,
          wrapper: null,
        };
        record.wrapper = function (event) {
          const filtered = filterIceEvent(event);
          if (filtered === null) return undefined;
          return value.call(target, filtered);
        };
        pushRecord(record);
        return nativeAdd.call(target, 'icecandidate', record.wrapper, false);
      },
    );
    report.patched.push('onicecandidate');
    return true;
  });

  // --- descriptions (SDP) -----------------------------------------------------
  const Description = typeof root.RTCSessionDescription === 'function' ? root.RTCSessionDescription : null;
  const DESCRIPTION_TYPES = ['offer', 'answer', 'pranswer', 'rollback'];

  /**
   * Rebuild a description with a filtered SDP while preserving its **class**.
   *
   * Blink resolves `createOffer()`/`createAnswer()` with a plain `{sdp, type}` dictionary
   * (`instanceof RTCSessionDescription` is false), while `pc.localDescription` is a real
   * `RTCSessionDescription` instance. Handing back the wrong shape would be its own tell, so the
   * rewrite mirrors whatever the page was given: an instance stays an instance, a dictionary stays a
   * dictionary with the same own-property order.
   */
  function buildDescription(description, type, sdp) {
    let isInstance = false;
    try {
      isInstance = !!Description && description instanceof Description;
    } catch (error) {
      isInstance = false;
    }
    if (isInstance && DESCRIPTION_TYPES.indexOf(type) !== -1) {
      try {
        return new Description({ type, sdp });
      } catch (error) {
        note('webrtc', error);
      }
    }
    try {
      const copy = {};
      const keys = Object.keys(description);
      for (let index = 0; index < keys.length; index += 1) copy[keys[index]] = description[keys[index]];
      copy.sdp = sdp;
      if (typeof copy.type !== 'string' || copy.type === '') copy.type = type;
      return copy;
    } catch (error) {
      note('webrtc', error);
      return description;
    }
  }

  function wrapDescription(description) {
    if (!description || typeof description !== 'object') return description;
    let sdp;
    let type;
    try {
      sdp = description.sdp;
      type = typeof description.type === 'string' ? description.type : '';
    } catch (error) {
      return description;
    }
    if (typeof sdp !== 'string' || sdp === '') return description;
    let filtered;
    try {
      filtered = rules.filterSdp(sdp, allow);
    } catch (error) {
      note('webrtc', error);
      return description;
    }
    if (filtered === sdp) return description;
    return buildDescription(description, type, filtered);
  }

  const DESCRIPTION_METHODS = ['createOffer', 'createAnswer', 'setLocalDescription'];
  for (let index = 0; index < DESCRIPTION_METHODS.length; index += 1) {
    const name = DESCRIPTION_METHODS[index];
    safely('webrtc', () => {
      const descriptor = Object.getOwnPropertyDescriptor(proto, name);
      if (!descriptor || typeof descriptor.value !== 'function') return false;
      const native = descriptor.value;
      defineMethod(proto, name, function () {
        const result = native.apply(this, arguments);
        if (!result || typeof result.then !== 'function') return result;
        return result.then((value) => wrapDescription(value));
      });
      report.patched.push(name);
      return true;
    });
  }

  const DESCRIPTION_ACCESSORS = ['localDescription', 'currentLocalDescription', 'pendingLocalDescription'];
  for (let index = 0; index < DESCRIPTION_ACCESSORS.length; index += 1) {
    const name = DESCRIPTION_ACCESSORS[index];
    safely('webrtc', () => {
      const descriptor = Object.getOwnPropertyDescriptor(proto, name);
      if (!descriptor || typeof descriptor.get !== 'function') return false;
      const nativeGet = descriptor.get;
      defineAccessor(proto, name, function () {
        return wrapDescription(nativeGet.call(this));
      }, null);
      report.patched.push(name);
      return true;
    });
  }

  // --- constructor ------------------------------------------------------------
  safely('webrtc', () => {
    const wrapper = new Proxy(original, {
      construct(ctor, args, newTarget) {
        // `new RTCPeerConnection()` must land on the real prototype; a subclass keeps its own.
        return Reflect.construct(ctor, args, newTarget === wrapper ? ctor : newTarget);
      },
    });
    hide(wrapper, originalName);
    for (let index = 0; index < CONSTRUCTOR_NAMES.length; index += 1) {
      const name = CONSTRUCTOR_NAMES[index];
      let current;
      try {
        current = root[name];
      } catch (error) {
        current = null;
      }
      if (current !== original) continue;
      const previous = Object.getOwnPropertyDescriptor(root, name);
      Object.defineProperty(root, name, {
        value: wrapper,
        writable: true,
        enumerable: previous ? !!previous.enumerable : false,
        configurable: true,
      });
      report.patched.push('window.' + name);
    }
    const constructorDescriptor = Object.getOwnPropertyDescriptor(proto, 'constructor');
    if (constructorDescriptor) {
      Object.defineProperty(proto, 'constructor', {
        value: wrapper,
        writable: true,
        enumerable: !!constructorDescriptor.enumerable,
        configurable: true,
      });
      report.patched.push('constructor');
    }
    return true;
  });

  report.applied = report.patched.length > 0;
  report.reason = report.applied ? 'applied' : 'nothing-patched';
  return report;
}

/** `installWebrtcShield` as injectable source: `(<source>)(rules, allowedPublicIps, kernel)`. */
export const WEBRTC_SHIELD_SOURCE = `(${installWebrtcShield.toString()})`;

// =================================================================================================
// module spec (manager ABI, contract C2)
// =================================================================================================

/**
 * Build the statements the stealth manager splices into its module IIFE.
 *
 * The manager's wrapper already provides `S` (the in-page kernel) and has taken the `applied` /
 * `enabled` guards, so this only has to hand the rules and the allow list to the shield.
 *
 * @param {object} ctx frozen stealth context from `buildStealthContext()`
 * @returns {string} JavaScript statements
 */
export function buildWebrtcSource(ctx) {
  const context = isPlainObject(ctx) ? ctx : {};
  const flags = isPlainObject(context.flags) ? context.flags : {};
  if (flags.webrtcShield === false) {
    // The operator turned the shield off for this fingerprint: install nothing, add no surface.
    return '/* webrtc shield disabled by fingerprint.webrtcShield = false */\nvoid 0;';
  }
  const allowed = Array.isArray(context.allowedPublicIps) ? context.allowedPublicIps.map((entry) => String(entry)) : [];
  return [
    'var webrtcKernel = (typeof S !== "undefined" && S) ? S : (window.__fbStealth || null);',
    `var webrtcRules = ${WEBRTC_RULES_SOURCE.trim()};`,
    `var webrtcShield = ${WEBRTC_SHIELD_SOURCE}(webrtcRules, ${JSON.stringify(allowed)}, webrtcKernel);`,
    'if (webrtcShield && webrtcShield.applied !== true) {',
    '  var webrtcSkip = String(webrtcShield.reason || "");',
    '  /* A browser without WebRTC has nothing to shield: that is graceful degradation, not a failure. */',
    '  if (webrtcSkip !== "no-rtcpeerconnection" && webrtcSkip !== "no-window") {',
    '    try { webrtcKernel.error("webrtc", new Error("shield not applied: " + webrtcSkip)); } catch (ignored) {}',
    '  }',
    '}',
  ].join('\n');
}

/** Manager module spec (contract C2: `{ name, order, label, requires, buildSource }`). */
export const webrtcModule = Object.freeze({
  name: WEBRTC_MODULE_NAME,
  order: WEBRTC_MODULE_ORDER,
  label: WEBRTC_MODULE_NAME,
  requires: Object.freeze([]),
  description:
    'WebRTC public-IP shield: drops blocked ICE candidates (private, loopback, link-local, CGNAT, ' +
    'ULA, mDNS, and any public address outside allowedPublicIps) from candidate events and scrubs ' +
    'blocked addresses out of SDP candidate/connection/origin lines.',
  buildSource: buildWebrtcSource,
});

export default webrtcModule;

// No registration side effect: `loadBuiltinModules()` discovers this file through the exported spec
// (or registers it explicitly, as `tests/browser/webrtc.test.js` does). Importing the pure helpers for
// a unit test must not mutate the global module registry.

// Re-exported rule helpers (the tested implementations, also inlined into the page).
export {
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
};

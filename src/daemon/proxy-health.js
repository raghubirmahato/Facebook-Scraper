/**
 * Proxy health: probe each configured proxy, score it, persist the results and rank the pool.
 *
 * Why this exists
 * ---------------
 * The single largest real-world failure mode for a logged-in scraper is a bad egress: a datacenter
 * IP with a burnt reputation gets a checkpoint within minutes regardless of how perfect the browser
 * fingerprint is. Fingerprint evasion buys nothing on a blacklisted IP. This module makes egress
 * quality *measurable and enforceable*:
 *
 * - `probeProxy()` sends one request through the proxy (Playwright's request API, which already
 *   supports http/https/socks proxies and proxy auth) to an IP-echo endpoint and records the observed
 *   egress IP, latency and status.
 * - `scoreProxy()` turns a probe into a 0..1 score (latency penalty, hard failure, egress not on the
 *   configured allow-list => likely leak).
 * - `createProxyHealthStore()` persists per-proxy results under `<stateDir>/proxy-health.json` and
 *   `rankProxies()` orders the pool healthy-first, so rotation never picks a dead/burnt proxy while a
 *   good one is available.
 *
 * Everything network-facing is injectable (`requestFactory`, `now`, `clock`) so the unit tests never
 * touch the network.
 */
import fs from 'node:fs';
import path from 'node:path';

import { ensureDir, readJsonFile, writeJsonAtomic } from '../util/paths.js';

/** Score below this means "do not use unless nothing else is left". */
export const DEFAULT_MIN_SCORE = 0.5;

/** Score for a proxy that has never been probed (neutral: usable but unproven). */
export const UNPROBED_SCORE = 0.5;

/** Weighted score for a failed probe. */
export const FAILED_SCORE = 0;

/** Latency at or above this loses the full latency component. */
export const LATENCY_FULL_PENALTY_MS = 5000;

/** Default IP echo endpoint; override with `proxyHealth.probeUrl`. */
export const DEFAULT_PROBE_URL = 'https://api.ipify.org?format=json';

let cachedPlaywright = null;
async function loadPlaywright() {
  if (cachedPlaywright) return cachedPlaywright;
  cachedPlaywright = await import('playwright');
  return cachedPlaywright;
}

/**
 * Extract an egress IP from an arbitrary echo response body.
 * Accepts `{"ip":"1.2.3.4"}`, `{"ip_address":"..."}`, or a bare `1.2.3.4` body.
 * @param {string} text
 * @returns {string|null}
 */
export function parseEgressIp(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  const trimmed = text.trim();
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object') {
      const candidate = parsed.ip ?? parsed.ip_address ?? parsed.address ?? parsed.query;
      if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim();
    }
  } catch {
    /* not JSON: fall through to the bare-address form */
  }
  const match = /^([0-9a-fA-F:.]+)$/.exec(trimmed);
  return match ? match[1] : null;
}

/**
 * Score a probe result on a 0..1 scale.
 *
 * Components: availability (hard fail => 0), latency (linear penalty from 1s to 5s), and egress
 * allow-list compliance (when `allowedPublicIps` is non-empty, an off-list egress is a leak).
 *
 * @param {{ ok?: boolean, latencyMs?: number, egressIp?: string|null, status?: number|null } | null} probe
 * @param {{ allowedPublicIps?: string[], minScore?: number }} [options]
 * @returns {{ score: number, reasons: string[] }}
 */
export function scoreProxy(probe, options = {}) {
  const reasons = [];
  if (!probe || probe.ok !== true) {
    return { score: FAILED_SCORE, reasons: ['probe-failed'] };
  }

  let score = 1;
  const latency = Number(probe.latencyMs);
  if (Number.isFinite(latency) && latency > 1000) {
    const span = LATENCY_FULL_PENALTY_MS - 1000;
    const penalty = Math.min(1, (latency - 1000) / span) * 0.6;
    score -= penalty;
    if (penalty > 0.2) reasons.push(`slow:${Math.round(latency)}ms`);
  }

  const status = Number(probe.status);
  if (Number.isFinite(status) && status >= 400) {
    score -= 0.5;
    reasons.push(`http-${status}`);
  }

  const allowed = Array.isArray(options.allowedPublicIps) ? options.allowedPublicIps.filter(Boolean) : [];
  const egress = typeof probe.egressIp === 'string' ? probe.egressIp : '';
  if (egress === '') {
    score -= 0.2;
    reasons.push('no-egress-ip');
  } else if (allowed.length > 0 && !allowed.includes(egress)) {
    score -= 0.6;
    reasons.push(`egress-not-allowed:${egress}`);
  }

  const clamped = Math.max(0, Math.min(1, Number(score.toFixed(3))));
  if (reasons.length === 0) reasons.push('healthy');
  return { score: clamped, reasons };
}

/**
 * Probe one proxy through Playwright's request API.
 *
 * @param {{ server: string, username?: string|null, password?: string|null }} proxy
 * @param {{
 *   probeUrl?: string,
 *   timeoutMs?: number,
 *   allowedPublicIps?: string[],
 *   requestFactory?: (options: object) => Promise<{ get: Function, dispose: Function }>,
 *   now?: () => number,
 * }} [options]
 * @returns {Promise<{ proxy: string, ok: boolean, status: number|null, latencyMs: number, egressIp: string|null,
 *   score: number, reasons: string[], error?: string, checkedAt: string }>}
 */
export async function probeProxy(proxy, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const probeUrl = typeof opts.probeUrl === 'string' && opts.probeUrl !== '' ? opts.probeUrl : DEFAULT_PROBE_URL;
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 10000;
  const checkedAt = new Date(now()).toISOString();
  const label = typeof proxy?.server === 'string' ? proxy.server : '<invalid-proxy>';

  if (!proxy || typeof proxy.server !== 'string' || proxy.server === '') {
    return { proxy: label, ok: false, status: null, latencyMs: 0, egressIp: null, score: 0, reasons: ['invalid-proxy'], error: 'proxy.server missing', checkedAt };
  }

  let requestApi = null;
  let dispose = null;
  const started = now();
  try {
    const factory = typeof opts.requestFactory === 'function' ? opts.requestFactory : null;
    if (factory) {
      const ctx = await factory({
        proxy: {
          server: proxy.server,
          ...(typeof proxy.username === 'string' && proxy.username !== '' ? { username: proxy.username } : {}),
          ...(typeof proxy.password === 'string' && proxy.password !== '' ? { password: proxy.password } : {}),
        },
        timeout: timeoutMs,
      });
      requestApi = ctx;
      dispose = ctx.dispose;
    } else {
      const pw = await loadPlaywright();
      const ctx = await pw.request.newContext({
        proxy: {
          server: proxy.server,
          ...(typeof proxy.username === 'string' && proxy.username !== '' ? { username: proxy.username } : {}),
          ...(typeof proxy.password === 'string' && proxy.password !== '' ? { password: proxy.password } : {}),
        },
        timeout: timeoutMs,
      });
      requestApi = ctx;
      dispose = () => ctx.dispose();
    }

    const response = await requestApi.get(probeUrl);
    const latencyMs = Math.max(0, now() - started);
    const status = typeof response.status === 'function' ? response.status() : null;
    let body = '';
    try {
      body = await response.text();
    } catch {
      body = '';
    }
    const egressIp = parseEgressIp(body);
    const ok = Number.isFinite(status) && status >= 200 && status < 300;
    const scored = scoreProxy({ ok, latencyMs, egressIp, status }, opts);
    return {
      proxy: label,
      ok,
      status: Number.isFinite(status) ? status : null,
      latencyMs,
      egressIp,
      score: scored.score,
      reasons: scored.reasons,
      checkedAt,
    };
  } catch (error) {
    return {
      proxy: label,
      ok: false,
      status: null,
      latencyMs: Math.max(0, now() - started),
      egressIp: null,
      score: FAILED_SCORE,
      reasons: ['probe-error'],
      error: String(error?.message ?? error).slice(0, 300),
      checkedAt,
    };
  } finally {
    if (typeof dispose === 'function') {
      try {
        await dispose();
      } catch {
        /* dispose is best effort */
      }
    }
  }
}

/** Shape of one persisted health record. */
function normalizeRecord(result) {
  if (!result || typeof result !== 'object') return null;
  const proxy = typeof result.proxy === 'string' ? result.proxy : '';
  if (proxy === '') return null;
  return {
    proxy,
    ok: result.ok === true,
    status: Number.isFinite(result.status) ? result.status : null,
    latencyMs: Number.isFinite(result.latencyMs) ? result.latencyMs : 0,
    egressIp: typeof result.egressIp === 'string' ? result.egressIp : null,
    score: Number.isFinite(result.score) ? Math.max(0, Math.min(1, result.score)) : 0,
    reasons: Array.isArray(result.reasons) ? result.reasons.filter((r) => typeof r === 'string').slice(0, 8) : [],
    checkedAt: typeof result.checkedAt === 'string' ? result.checkedAt : new Date().toISOString(),
    ...(typeof result.error === 'string' ? { error: result.error.slice(0, 300) } : {}),
  };
}

/**
 * Create the persisted proxy-health store.
 *
 * @param {string} stateDir directory for `proxy-health.json`
 * @param {{ logger?: object }} [options]
 * @returns {object} store API
 */
export function createProxyHealthStore(stateDir, { logger } = {}) {
  const file = path.join(path.resolve(stateDir), 'proxy-health.json');

  function load() {
    try {
      const data = readJsonFile(file, { allowMissing: true });
      const records = Array.isArray(data?.records) ? data.records.map(normalizeRecord).filter(Boolean) : [];
      return { version: 1, updatedAt: typeof data?.updatedAt === 'string' ? data.updatedAt : null, records };
    } catch {
      return { version: 1, updatedAt: null, records: [] };
    }
  }

  function save(store) {
    ensureDir(path.dirname(file));
    writeJsonAtomic(file, {
      version: 1,
      updatedAt: new Date().toISOString(),
      records: store.records,
    });
  }

  function record(result) {
    const normalized = normalizeRecord(result);
    if (!normalized) return null;
    const store = load();
    const index = store.records.findIndex((entry) => entry.proxy === normalized.proxy);
    if (index >= 0) store.records[index] = normalized;
    else store.records.push(normalized);
    save(store);
    logger?.info?.('proxy health recorded', {
      proxy: normalized.proxy,
      score: normalized.score,
      egressIp: normalized.egressIp,
    });
    return normalized;
  }

  function get(proxyServer) {
    const store = load();
    return store.records.find((entry) => entry.proxy === proxyServer) ?? null;
  }

  function all() {
    return load().records;
  }

  return { file, load, record, get, all };
}

/**
 * Order proxies healthy-first. Unprobed proxies rank ahead of failed ones (they are unknown, not bad),
 * behind healthy ones. A score below `minScore` is treated as last resort.
 *
 * @param {Array<{ id?: string, server: string }>} proxies
 * @param {{ store?: { get: (server: string) => object|null } | null, minScore?: number }} [options]
 * @returns {Array<{ proxy: object, health: object|null, score: number, healthy: boolean }>}
 */
export function rankProxies(proxies, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const store = opts.store ?? null;
  const minScore = Number.isFinite(opts.minScore) ? opts.minScore : DEFAULT_MIN_SCORE;
  const ranked = [];
  for (const proxy of Array.isArray(proxies) ? proxies : []) {
    if (!proxy || typeof proxy.server !== 'string' || proxy.server === '') continue;
    const health = store && typeof store.get === 'function' ? store.get(proxy.server) : null;
    const score = health ? health.score : UNPROBED_SCORE;
    ranked.push({ proxy, health, score, healthy: score >= minScore });
  }
  ranked.sort((a, b) => {
    if (a.healthy !== b.healthy) return a.healthy ? -1 : 1;
    if (b.score !== a.score) return b.score - a.score;
    return String(a.proxy.id ?? a.proxy.server).localeCompare(String(b.proxy.id ?? b.proxy.server));
  });
  return ranked;
}

/**
 * Prune records older than `retainDays` (a proxy can recover; stale verdicts must expire).
 * @param {string} stateDir
 * @param {{ retainDays?: number, now?: number }} [options]
 * @returns {number} records removed
 */
export function pruneProxyHealth(stateDir, { retainDays = 7, now = Date.now() } = {}) {
  const file = path.join(path.resolve(stateDir), 'proxy-health.json');
  if (!fs.existsSync(file)) return 0;
  let store;
  try {
    store = readJsonFile(file);
  } catch {
    return 0;
  }
  const records = Array.isArray(store?.records) ? store.records : [];
  const cutoff = now - Math.max(1, retainDays) * 86400000;
  const kept = records.filter((entry) => {
    const at = Date.parse(entry?.checkedAt ?? '');
    return Number.isFinite(at) && at >= cutoff;
  });
  const removed = records.length - kept.length;
  if (removed > 0) {
    writeJsonAtomic(file, { version: 1, updatedAt: new Date(now).toISOString(), records: kept });
  }
  return removed;
}
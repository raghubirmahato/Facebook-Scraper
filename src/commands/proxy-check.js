/**
 * proxy:check — probe every configured proxy and report its health score.
 *
 * Usage: proxy:check [--profile <name>] [--json]
 *
 * For each distinct proxy (the profile's proxy plus every enabled pool entry) one request is sent
 * through it to `proxyHealth.probeUrl`. The observed egress IP, latency and status are scored, stored
 * in `<stateDir>/proxy-health.json`, and the pool is ranked healthy-first. A proxy whose egress is not
 * in the profile's `allowedPublicIps` is flagged as a leak (it defeats the WebRTC allow-list and the
 * whole device story).
 *
 * Exit code: 0 when every proxy probed successfully, 1 when any failed.
 */
import { resolveProfile } from '../config.js';
import {
  createProxyHealthStore,
  probeProxy,
  pruneProxyHealth,
  rankProxies,
} from '../daemon/proxy-health.js';

/** Distinct enabled proxies for a profile (profile proxy first, then pool entries). */
function collectProxies(config, profile) {
  const pool = [];
  if (profile.proxy && profile.proxy.enabled !== false) {
    pool.push({ ...profile.proxy, id: profile.proxy.id ?? 'profile-proxy' });
  }
  for (const entry of Array.isArray(config.proxyPool) ? config.proxyPool : []) {
    if (entry && entry.enabled !== false) pool.push(entry);
  }
  const seen = new Set();
  const distinct = [];
  for (const proxy of pool) {
    if (!proxy || typeof proxy.server !== 'string' || proxy.server === '') continue;
    if (seen.has(proxy.server)) continue;
    seen.add(proxy.server);
    distinct.push(proxy);
  }
  return distinct;
}

/**
 * @param {object} ctx CLI context
 * @returns {Promise<number>} process exit code
 */
export async function run(ctx) {
  const { config, logger, json, profile, profileName } = ctx;
  const targetProfile = profile ?? resolveProfile(config, profileName ?? config.profiles?.[0]?.name);
  const healthCfg = targetProfile.proxyHealth ?? { probeUrl: undefined, timeoutMs: 10000, minScore: 0.5, retainDays: 7 };

  const proxies = collectProxies(config, targetProfile);
  const store = createProxyHealthStore(targetProfile.stateDir, { logger });

  if (proxies.length === 0) {
    const report = {
      ok: true,
      profile: targetProfile.name,
      note: 'no proxies configured: direct connection',
      proxies: [],
      ranked: [],
      timestamp: new Date().toISOString(),
    };
    if (json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    else logger.warn('no proxies configured (direct connection)');
    return 0;
  }

  const results = [];
  for (const proxy of proxies) {
    logger.info('probing proxy', { proxy: proxy.server, id: proxy.id ?? null });
    const health = await probeProxy(proxy, {
      probeUrl: healthCfg.probeUrl,
      timeoutMs: healthCfg.timeoutMs,
      allowedPublicIps: targetProfile.allowedPublicIps ?? [],
    });
    store.record(health);
    results.push({ ...health, id: proxy.id ?? null, region: proxy.region ?? null });

    logger.info('proxy probed', {
      proxy: proxy.server,
      ok: health.ok,
      score: health.score,
      egressIp: health.egressIp,
      latencyMs: health.latencyMs,
      reasons: health.reasons,
    });
  }

  pruneProxyHealth(targetProfile.stateDir, { retainDays: healthCfg.retainDays });

  const ranked = rankProxies(proxies, { store, minScore: healthCfg.minScore });
  const ok = results.every((result) => result.ok === true);
  const report = {
    ok,
    profile: targetProfile.name,
    probeUrl: healthCfg.probeUrl,
    proxies: results,
    ranked: ranked.map((entry) => ({
      id: entry.proxy.id ?? null,
      server: entry.proxy.server,
      score: entry.score,
      healthy: entry.healthy,
      egressIp: entry.health?.egressIp ?? null,
    })),
    timestamp: new Date().toISOString(),
  };

  if (json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    const lines = results.map(
      (result) =>
        `${result.ok ? 'OK  ' : 'FAIL'} ${result.proxy} score=${result.score.toFixed(2)} egress=${result.egressIp ?? '?'} ${result.latencyMs}ms${result.reasons?.length ? ` (${result.reasons.join(', ')})` : ''}`,
    );
    process.stdout.write(`${lines.join('\n')}\n`);
  }

  return ok ? 0 : 1;
}

export const summary = 'Probe configured proxies, score their health and rank the pool';

export async function help() {
  return `
proxy:check [--profile <name>] [--json]

Probes every distinct proxy (the profile proxy plus each enabled proxyPool entry) through
proxyHealth.probeUrl, scores the result (availability, latency, egress allow-list), stores it in
<stateDir>/proxy-health.json and ranks the pool healthy-first.

A proxy whose egress IP is not in allowedPublicIps is flagged: it would leak a different address than
the WebRTC shield advertises.

Exit code: 0 = every proxy healthy, 1 = at least one failed.
  `.trim();
}
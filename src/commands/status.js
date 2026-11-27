/**
 * status — one-screen operational report: trust, warm-up ramp, risk, proxy health, sessions.
 *
 * Usage: status [--profile <name>] [--json]
 *
 * This is the operator's early-warning panel. Before (and during) a live run it answers:
 * - how much runway does the warm-up budget allow right now?
 * - is trust degraded by recent challenges, and how fast is it recovering?
 * - what does the risk ledger suggest (continue / slow / cool / rotate)?
 * - which proxies are healthy, and what egress IP did each show?
 * - is the configured activity window currently open?
 */
import { resolveProfile } from '../config.js';
import { createRiskLedger, suggestAction } from '../daemon/risk-ledger.js';
import { createProxyHealthStore, rankProxies } from '../daemon/proxy-health.js';
import { loadTrustState, computeWarmup, effectiveBudget, normalizeWarmupConfig } from '../session/warmup.js';
import { isActiveWindow, minutesOfDay, normalizeScheduleConfig } from '../human/schedule.js';
import { listSessions } from '../session/store.js';

/**
 * @param {object} ctx CLI context
 * @returns {Promise<number>} process exit code
 */
export async function run(ctx) {
  const { config, logger, json, profile, profileName } = ctx;
  const target = profile ?? resolveProfile(config, profileName ?? config.profiles?.[0]?.name);
  const now = Date.now();

  const warmupCfg = normalizeWarmupConfig(target.warmup);
  const scheduleCfg = normalizeScheduleConfig(target.schedule);
  const trust = loadTrustState(target.stateDir, target.name, { now });
  const warmup = computeWarmup(warmupCfg.accountCreatedAt, {
    now,
    warmupDays: warmupCfg.warmupDays,
    minBudgetFactor: warmupCfg.minBudgetFactor,
  });
  const baseBudget = target.rateLimit?.maxActionsPerDay ?? 0;
  const budget = effectiveBudget({ baseBudget, warmup, trust: trust.trust });

  const ledger = createRiskLedger(target.stateDir, { logger });
  const overall = ledger.score({ now });
  const suggestion = suggestAction(overall.score);

  const store = createProxyHealthStore(target.stateDir, { logger });
  const pool = [];
  if (target.proxy && target.proxy.enabled !== false) pool.push({ ...target.proxy, id: target.proxy.id ?? 'profile-proxy' });
  for (const entry of Array.isArray(config.proxyPool) ? config.proxyPool : []) {
    if (entry && entry.enabled !== false) pool.push(entry);
  }
  const ranked = rankProxies(pool, { store, minScore: target.proxyHealth?.minScore });

  let sessions = [];
  try {
    sessions = listSessions(target, { logger });
  } catch {
    sessions = [];
  }

  const report = {
    ok: true,
    profile: target.name,
    now: new Date(now).toISOString(),
    warmup: {
      enabled: warmupCfg.enabled,
      accountCreatedAt: warmupCfg.accountCreatedAt,
      phase: warmup.phase,
      ageDays: warmup.ageDays,
      ramp: warmup.ramp,
    },
    trust: {
      score: Number(trust.trust.toFixed(3)),
      challenges: trust.challenges,
      lastChallengeAt: trust.lastChallengeAt,
      totalActions: trust.totalActions,
    },
    budget: {
      basePerDay: baseBudget,
      effectivePerDay: budget.budget,
      factor: budget.factor,
    },
    risk: {
      score: overall.score,
      suggestion,
      samples: overall.samples,
      lastAt: overall.lastAt,
      kinds: overall.kinds,
    },
    schedule: {
      enabled: scheduleCfg.enabled,
      activeStart: scheduleCfg.activeStart,
      activeEnd: scheduleCfg.activeEnd,
      timezone: scheduleCfg.timezone,
      activeNow: isActiveWindow(now, scheduleCfg),
      localMinutes: minutesOfDay(now, scheduleCfg.timezone),
    },
    proxies: ranked.map((entry) => ({
      id: entry.proxy.id ?? null,
      server: entry.proxy.server,
      score: entry.score,
      healthy: entry.healthy,
      egressIp: entry.health?.egressIp ?? null,
      checkedAt: entry.health?.checkedAt ?? null,
    })),
    sessions: {
      total: sessions.length,
      healthy: sessions.filter((session) => session.healthy !== false).length,
      lastUsedAt: sessions[0]?.lastUsedAt ?? null,
    },
  };

  if (json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    return 0;
  }

  const lines = [
    `profile      ${report.profile}`,
    `warmup       ${report.warmup.enabled ? `${report.warmup.phase} (${report.warmup.ageDays}d old, ramp ${report.warmup.ramp})` : 'disabled'}`,
    `trust        ${report.trust.score} (${report.trust.challenges} challenges, ${report.trust.totalActions} actions)`,
    `budget/day   ${report.budget.effectivePerDay} of ${report.budget.basePerDay} (factor ${report.budget.factor})`,
    `risk         ${report.risk.score} => ${report.risk.suggestion}`,
    `schedule     ${report.schedule.enabled ? `${report.schedule.activeStart}-${report.schedule.activeEnd} ${report.schedule.timezone} (${report.schedule.activeNow ? 'OPEN' : 'closed'})` : 'disabled'}`,
    `proxies      ${report.proxies.length === 0 ? 'none (direct)' : report.proxies.map((p) => `${p.healthy ? 'OK' : 'BAD'} ${p.server} ${p.score.toFixed(2)} ${p.egressIp ?? '?'}`).join(' | ')}`,
    `sessions     ${report.sessions.total} (${report.sessions.healthy} healthy)`,
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

export const summary = 'Show trust, warm-up budget, risk, proxy health and schedule state';

export async function help() {
  return `
status [--profile <name>] [--json]

Prints the operational state for a profile: warm-up ramp and effective daily budget (account-age
based), trust score and challenge count, risk-ledger score and suggested action, proxy health with
egress IPs, and whether the activity window is open.
  `.trim();
}
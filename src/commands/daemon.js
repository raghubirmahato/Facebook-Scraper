/**
 * daemon — 24/7 supervisor: target cycles, checkpoints, watchdog, challenge handling.
 *
 * Usage: daemon [--profile <name>] [--max-cycles <n>] [--target <id>] [--json]
 *
 * Wiring notes (contract-compliant):
 * - Rate limiter comes from `createRateLimiter({...rateLimit, clock, sleep, logger})` — not a class.
 * - Quiet hours: `normalizeQuietHours()` + `isQuietHours()` from rate/quiet-hours.js.
 * - Backoff: `createBackoff({baseMs, factor, capMs, maxRetries})` — next() returns a delay or 'BACKOFF_EXHAUSTED'.
 * - Evidence: captureEvidence(page, {profile, target, kind}) and pruneEvidence(dir, {retainDays, logger}).
 * - Session health: markSessionUsed/updateSessionHealth/rotateSession from session/store.js.
 * - resolveSession is re-exported from stealth/launch.js (see src/stealth/launch.js).
 * - writeJsonFile/appendJsonLines live in util/paths.js.
 */
import { chromium } from 'playwright';
import path from 'node:path';
import {
  pathExists,
  projectRoot,
  readJsonFile,
  writeJsonFile,
  ensureDir,
  appendJsonLines,
} from '../util/paths.js';
import {
  launchStealthContext,
  resolveSession,
} from '../stealth/launch.js';
import { useExtractors } from '../scraper/extractors/index.js';
import { attachGraphqlInterceptor } from '../scraper/graphql/interceptor.js';
import { loadCheckpoint, saveCheckpoint, filterNew, rememberKeys } from '../scraper/checkpoint.js';
import { gotoWithRetry } from '../util/retry.js';
import { classifyResponse, detectPageChallenge } from '../daemon/challenge.js';
import { createBackoff } from '../daemon/backoff.js';
import { captureEvidence, pruneEvidence } from '../daemon/evidence.js';
import {
  markSessionUsed,
  updateSessionHealth,
  rotateSession,
} from '../session/store.js';
import { createProxyRotatorFromConfig } from '../daemon/proxy-rotation.js';
import { createRiskLedger, suggestAction } from '../daemon/risk-ledger.js';
import { createProxyHealthStore, rankProxies } from '../daemon/proxy-health.js';
import { planCycle, createSessionState } from '../daemon/pacing.js';
import { createRateLimiter } from '../rate/index.js';
import { normalizeQuietHours, isQuietHours } from '../rate/quiet-hours.js';
import {
  loadTrustState,
  saveTrustState,
  recoverTrust,
  applyChallenge,
  applySuccess,
  computeWarmup,
  effectiveBudget,
  normalizeWarmupConfig,
} from '../session/warmup.js';
import { normalizeScheduleConfig, isActiveWindow, msUntilActive, dwellMs } from '../human/schedule.js';
import { createLogger } from '../logger.js';
import { ConfigError } from '../config.js';

const HEARTBEAT_FILE = '.hackdev/daemon-heartbeat';

/** Choose the DOM extractor set for a target kind (group-page covers both groups and pages). */
function extractorsForKind(kind) {
  switch (String(kind ?? '').toLowerCase()) {
    case 'profile':
      return ['profile'];
    case 'friends':
      return ['friends'];
    case 'timeline':
    case 'posts':
      return ['timeline'];
    case 'group':
    case 'page':
      return ['group-page'];
    default:
      return ['profile', 'friends', 'timeline', 'group-page'];
  }
}

/**
 * @param {object} ctx CLI context
 * @returns {Promise<number>} process exit code
 */
export async function run(ctx) {
  const { config, logger, json, profile, argv } = ctx;

  const maxCycles = argv.findIndex((a) => a === '--max-cycles') >= 0 ? parseInt(argv[argv.indexOf('--max-cycles') + 1], 10) : config.daemon?.maxCycles ?? 0;
  const targetId = argv.findIndex((a) => a === '--target') >= 0 ? argv[argv.indexOf('--target') + 1] : null;

  // Resolve session (second arg is the store options bag: {now, seed, force, logger})
  const session = await resolveSession(profile, {});
  const proxyRotator = createProxyRotatorFromConfig(config, profile);
  const rateLimiter = createRateLimiter({
    ...config.rateLimit,
    clock: Date.now,
    logger: logger.child({ component: 'rate-limiter' }),
  });
  const quietHoursCfg = normalizeQuietHours(profile.quietHours ?? config.quietHours ?? {});

  // Operational state: warm-up ramp, persistent trust, risk ledger, proxy health, session clock.
  const warmupCfg = normalizeWarmupConfig(profile.warmup);
  const scheduleCfg = normalizeScheduleConfig(profile.schedule);
  const ledger = createRiskLedger(profile.stateDir, { logger: logger.child({ component: 'risk' }) });
  const proxyHealth = createProxyHealthStore(profile.stateDir, { logger: logger.child({ component: 'proxy-health' }) });
  let trust = recoverTrust(loadTrustState(profile.stateDir, profile.name), { perDay: warmupCfg.recoveryPerDay });
  const warmup = computeWarmup(warmupCfg.accountCreatedAt, {
    now: Date.now(),
    warmupDays: warmupCfg.warmupDays,
    minBudgetFactor: warmupCfg.minBudgetFactor,
  });
  const baseDailyBudget = profile.rateLimit?.maxActionsPerDay ?? 0;
  let sessionState = createSessionState();
  let activeProxy = profile.proxy ?? null;

  /** Distinct enabled proxies for rotation (profile proxy + pool entries). */
  function proxyPool() {
    const pool = [];
    if (profile.proxy && profile.proxy.enabled !== false) pool.push(profile.proxy);
    for (const entry of Array.isArray(config.proxyPool) ? config.proxyPool : []) {
      if (entry && entry.enabled !== false) pool.push(entry);
    }
    const seen = new Set();
    return pool.filter((entry) => {
      if (!entry || typeof entry.server !== 'string' || seen.has(entry.server)) return false;
      seen.add(entry.server);
      return true;
    });
  }

  // Install signal handlers for graceful shutdown
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('shutdown signal received', { signal });
    try {
      await rateLimiter.close();
    } catch {}
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  let cycle = 0;
  let closeBrowser = null;
  let page = null;

  const writeHeartbeat = async () => {
    try {
      writeJsonFile(HEARTBEAT_FILE, {
        pid: process.pid,
        cycle,
        profile: profile.name,
        timestamp: new Date().toISOString(),
      });
    } catch {}
  };

  const launchFresh = async () => {
    if (closeBrowser) await closeBrowser();
    // Merge profile config (userDataDir/browser/fingerprint) with the persisted session record (seed)
    // and the currently selected proxy, so a rotation actually changes the egress.
    const res = await launchStealthContext(
      { ...profile, ...session, ...(activeProxy ? { proxy: activeProxy } : {}) },
      {
        headless: true,
        stealth: true,
        profileUserDataDir: profile.userDataDir,
      },
    );
    closeBrowser = res.close;
    page = await res.context.newPage();
    return res.context;
  };

  /** A crashed renderer or a closed page must be replaced before the next cycle touches it. */
  const ensureBrowserHealthy = async () => {
    let healthy = false;
    try {
      healthy = Boolean(page) && !page.isClosed();
    } catch {
      healthy = false;
    }
    if (healthy) return;
    logger.warn('browser page unavailable; relaunching');
    await launchFresh();
  };

  /**
   * Cover browsing: ordinary feed browsing with no extraction, so the traffic mix is not 100%
   * target fetches. Failures are logged and swallowed: cover traffic is cosmetic, never critical.
   */
  const coverBrowse = async () => {
    try {
      const baseUrl = config.baseUrl || 'https://www.facebook.com';
      await gotoWithRetry(page, baseUrl, {
        logger: logger.child({ component: 'cover' }),
        timeout: config.browser?.timeoutMs ?? 45000,
      });
      const dwell = dwellMs();
      await page.waitForTimeout(Math.min(dwell, 15000));
      if (Math.random() < scheduleCfg.scrollProbability) {
        await page.evaluate(() => window.scrollBy(0, Math.round(120 + Math.random() * 700)));
        await page.waitForTimeout(400 + Math.random() * 1200);
      }
      logger.info('cover browse complete', { dwellMs: dwell });
    } catch (error) {
      logger.warn('cover browse failed', { error: error?.message ?? String(error) });
    }
  };

  await launchFresh();

  try {
    while (!shuttingDown && (maxCycles === 0 || cycle < maxCycles)) {
      cycle++;
      logger.info('daemon cycle start', { cycle });
      await writeHeartbeat();
      await ensureBrowserHealthy();

      try {

      // Pacing: warm-up budget, active window, quiet hours and session length decide the action.
      const now = Date.now();
      const quietNow = quietHoursCfg.enabled && quietHoursCfg.valid ? isQuietHours(now, quietHoursCfg) : false;
      const windowOpen = !scheduleCfg.enabled || isActiveWindow(now, scheduleCfg);
      const budgetNow = effectiveBudget({ baseBudget: baseDailyBudget, warmup, trust: trust.trust }).budget;
      const decision = planCycle({
        now,
        schedule: scheduleCfg,
        budget: budgetNow,
        session: sessionState,
        outsideWindow: quietNow || !windowOpen,
        msUntilWindow: quietNow ? 300000 : msUntilActive(now, scheduleCfg),
      });
      sessionState = decision.session;

      if (decision.action === 'sleep') {
        logger.info('pacing sleep', { reason: decision.reason, sleepMs: decision.sleepMs, trust: trust.trust, budget: budgetNow });
        await new Promise((r) => setTimeout(r, decision.sleepMs));
        continue;
      }

      if (decision.action === 'cover') {
        logger.info('pacing cover browse', { reason: decision.reason });
        await coverBrowse();
        trust = applySuccess(trust, { actions: 1 });
        saveTrustState(profile.stateDir, profile.name, trust);
        continue;
      }

      logger.debug('pacing harvest', { reason: decision.reason, trust: trust.trust, budget: budgetNow });

      // Rate limiter acquire
      const rateResult = await rateLimiter.acquire(1, { maxWaitMs: 300000 });
      if (!rateResult.ok) {
        if (rateResult.reason === 'TIMEOUT') {
          logger.warn('rate limiter timeout, skipping cycle');
          continue;
        }
      }

      const targets = (config.targets || []).filter((t) => t.enabled !== false);
      if (targetId) {
        const one = targets.find((t) => t.id === targetId);
        if (!one) throw new ConfigError(`target not found: ${targetId}`, { field: 'target' });
      }

      let cycleRecords = [];
      let anyChallenge = false;

      for (const target of targets) {
        if (targetId && target.id !== targetId) continue;
        if (target.profiles && !target.profiles.includes(profile.name)) continue;

        // Attach GraphQL interceptor
        const interceptor = attachGraphqlInterceptor(page, {
          baseUrl: config.baseUrl,
          graphqlPathPrefix: config.graphqlPathPrefix,
          logger: logger.child({ component: 'graphql' }),
        });

        try {
          await gotoWithRetry(page, target.url, {
            logger: logger.child({ component: 'nav' }),
            timeout: config.browser?.timeoutMs ?? 45000,
          });

          // Challenge detection
          let pageUrl = '';
          let pageTitle = '';
          try {
            pageUrl = page.url();
            pageTitle = await page.title();
          } catch {
            /* diagnostics only */
          }
          logger.debug('target navigated', { target: target.id, url: pageUrl, title: pageTitle });
          const challenge = await detectPageChallenge(page);
          if (challenge.blocked === true) {
            logger.warn('challenge detected', { target: target.id, kind: challenge.kind });
            anyChallenge = true;
            await captureEvidence(page, {
              dir: profile.evidence.dir,
              profile: profile.name,
              target: target.id,
              kind: challenge.kind,
              reason: challenge.reasons.join('; '),
              screenshots: profile.evidence.screenshots !== false,
              html: profile.evidence.html !== false,
              logger: logger.child({ component: 'evidence' }),
            });

            // Measurement: persist the detection signal, then decay trust so future runs slow down.
            ledger.record({
              at: new Date().toISOString(),
              profile: profile.name,
              proxy: activeProxy?.server ?? null,
              seed: session.seed ?? null,
              kind: challenge.kind,
              confidence: challenge.confidence,
              weight: 1,
            });
            trust = applyChallenge(trust, { decay: warmupCfg.challengeDecay });
            saveTrustState(profile.stateDir, profile.name, trust);
            const risk = ledger.score({ now: Date.now() });
            logger.warn('risk after challenge', {
              risk: risk.score,
              suggestion: suggestAction(risk.score),
              trust: trust.trust,
            });

            // Exponential backoff (createBackoff().next() throws when the retry budget is exhausted).
            const challengeBackoff = createBackoff(config.daemon?.challengeBackoff ?? {});
            for (;;) {
              let delay;
              try {
                delay = challengeBackoff.next();
              } catch {
                break; // budget exhausted: give up on this cycle and cool down
              }
              logger.info('challenge backoff', { delayMs: delay });
              await new Promise((r) => setTimeout(r, delay));
            }
            updateSessionHealth(profile, session.sessionId, { healthy: false, logger });
            // Rotate the identity: prefer the healthiest proxy from the ranked pool.
            if (config.daemon?.rotateOnUnhealthy) {
              let nextProxy = null;
              try {
                const candidates = proxyPool();
                const ranked = rankProxies(candidates, {
                  store: proxyHealth,
                  minScore: profile.proxyHealth?.minScore,
                });
                logger.debug('rotation candidates', {
                  pool: candidates.map((entry) => entry.server),
                  healthy: ranked.filter((entry) => entry.healthy).map((entry) => entry.proxy.server),
                  scores: ranked.map((entry) => ({ server: entry.proxy.server, score: entry.score, healthy: entry.healthy })),
                });
                nextProxy = ranked.find((entry) => entry.healthy)?.proxy ?? null;
              } catch (error) {
                logger.warn('proxy ranking failed', { error: error?.message ?? String(error) });
              }
              if (nextProxy) activeProxy = nextProxy;
              await rotateSession(profile, {
                reason: `challenge:${challenge.kind}`,
                ...(nextProxy ? { proxyServer: nextProxy.server } : {}),
                logger: logger.child({ component: 'rotation' }),
              });
              await launchFresh();
            }
            interceptor.detach();
            break; // end this cycle
          }

          // Extract: DOM extractors for this target kind, merged with the GraphQL interception.
          const glue = useExtractors({
            page,
            target: target.id,
            profileId: profile.name,
            baseUrl: config.baseUrl,
            graphql: interceptor,
            logger,
          });
          await glue.runAll({ extractors: extractorsForKind(target.kind) });
          const merged = await glue.flush();

          // Incremental filter: only records this target has not exported before.
          const checkpoint = loadCheckpoint(profile.checkpointDir, target.id, { logger });
          const keys = checkpoint?.keys ?? new Set();
          const { fresh, addedKeys } = filterNew(merged, keys);
          cycleRecords.push(...fresh);

          interceptor.detach();

          // Persist the resume index so the next cycle skips what this one exported.
          if (merged.length > 0) {
            rememberKeys(keys, addedKeys);
            saveCheckpoint(profile.checkpointDir, target.id, {
              keys,
              lastCursor: merged[merged.length - 1].data?.timestamp ?? null,
              logger,
            });
          }

          // Polite delay
          await page.waitForTimeout(1000 + Math.random() * 2000);
        } catch (err) {
          interceptor.detach();
          logger.error('target error', { target: target.id, error: err });
          await captureEvidence(page, {
            dir: profile.evidence.dir,
            profile: profile.name,
            target: target.id,
            kind: 'error',
            reason: err?.message ?? String(err),
            logger: logger.child({ component: 'evidence' }),
          });
          updateSessionHealth(profile, session.sessionId, { healthy: false, logger });
          break;
        }
      }

      // Write output for this cycle
      if (cycleRecords.length > 0) {
        const outDir = path.join(config.output.dir, profile.name);
        await ensureDir(outDir);
        const runId = new Date().toISOString().replace(/[:.]/g, '-');
        const jsonlPath = path.join(outDir, `run-${runId}.jsonl`);
        const manifestPath = path.join(outDir, `run-${runId}.manifest.json`);

        for (const record of cycleRecords) {
          appendJsonLines(jsonlPath, record);
        }

        const manifest = {
          runId,
          profile: profile.name,
          cycle,
          recordCount: cycleRecords.length,
          timestamp: new Date().toISOString(),
        };
        writeJsonFile(manifestPath, manifest);
        logger.info('cycle output written', { records: cycleRecords.length, jsonlPath });
      }

      // Health update
      if (!anyChallenge) {
        updateSessionHealth(profile, session.sessionId, { healthy: true, logger });
        trust = applySuccess(trust, { actions: cycleRecords.length });
        saveTrustState(profile.stateDir, profile.name, trust);
        logger.debug('trust updated', { trust: trust.trust, actions: cycleRecords.length });
      }
      markSessionUsed(profile, session.sessionId, {
        healthy: !anyChallenge,
        logger,
      });

      // Housekeeping: prune stale risk + proxy-health records so a recovered identity is not punished
      // by a week-old verdict.
      ledger.prune({ retainDays: 30 });
      if (profile.proxyHealth?.retainDays) {
        // pruneProxyHealth is cheap and idempotent; imported lazily to keep the top imports tidy.
        const { pruneProxyHealth } = await import('../daemon/proxy-health.js');
        pruneProxyHealth(profile.stateDir, { retainDays: profile.proxyHealth.retainDays });
      }

      // Prune evidence
      if (config.evidence?.retainDays) {
        await pruneEvidence(config.evidence.dir, {
          retainDays: config.evidence.retainDays,
          logger: logger.child({ component: 'evidence' }),
        });
      }

      // Cycle delay
      const cycleDelay = config.daemon?.cycleDelayMs ?? 30000;
      logger.debug('cycle delay', { delayMs: cycleDelay });
      await new Promise((r) => setTimeout(r, cycleDelay));
      } catch (cycleError) {
        // One bad cycle must never end a 24/7 run: log it, save evidence, back off, relaunch.
        logger.error('daemon cycle failed', { cycle, error: cycleError });
        try {
          await captureEvidence(page, {
            dir: profile.evidence.dir,
            profile: profile.name,
            target: targetId ?? 'cycle',
            kind: 'cycle-error',
            reason: cycleError?.message ?? String(cycleError),
            logger: logger.child({ component: 'evidence' }),
          });
        } catch {
          /* evidence is best effort */
        }
        const crashBackoff = createBackoff(config.daemon?.crashBackoff ?? {});
        let crashDelay = null;
        try {
          crashDelay = crashBackoff.next();
        } catch {
          crashDelay = null;
        }
        if (Number.isFinite(crashDelay)) {
          logger.info('crash backoff', { delayMs: crashDelay });
          await new Promise((r) => setTimeout(r, crashDelay));
        } else {
          logger.error('crash backoff exhausted; continuing with the next cycle');
        }
        try {
          await launchFresh();
        } catch (relaunchError) {
          logger.error('browser relaunch failed', { error: relaunchError });
        }
      }
    }

    logger.info('daemon finished', { cycles: cycle });
    return 0;
  } catch (err) {
    logger.error('daemon fatal error', { error: err });
    return 1;
  } finally {
    if (closeBrowser) await closeBrowser();
    await rateLimiter.close();
  }
}

export const summary = 'Run the 24/7 supervisor: target cycles, checkpoints, watchdog, challenge handling';

export async function help() {
  return `
daemon [--profile <name>] [--max-cycles <n>] [--target <id>] [--json]

Runs continuously:
- Cycles through enabled targets (filtered by --target)
- Respects quiet hours, rate limits and per-run budgets
- Detects challenges (checkpoint, captcha, unusual activity) and backs off exponentially
- On challenge: captures evidence, rotates profile/proxy, cools down
- Writes checkpoints for incremental resumption
- Heartbeat written to ${HEARTBEAT_FILE}
- Graceful SIGINT/SIGTERM shutdown

Use --max-cycles to limit for testing.
  `.trim();
}
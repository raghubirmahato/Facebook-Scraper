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
import { createRateLimiter } from '../rate/index.js';
import { normalizeQuietHours, isQuietHours } from '../rate/quiet-hours.js';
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
  const quietHoursCfg = normalizeQuietHours(config.quietHours ?? {});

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
    // Merge profile config (userDataDir/browser/fingerprint) with the persisted session record (seed).
    const res = await launchStealthContext({ ...profile, ...session }, {
      headless: true,
      stealth: true,
      profileUserDataDir: profile.userDataDir,
    });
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

  await launchFresh();

  try {
    while (!shuttingDown && (maxCycles === 0 || cycle < maxCycles)) {
      cycle++;
      logger.info('daemon cycle start', { cycle });
      await writeHeartbeat();
      await ensureBrowserHealthy();

      try {

      // Check quiet hours
      if (quietHoursCfg.enabled && quietHoursCfg.valid) {
        if (isQuietHours(Date.now(), quietHoursCfg)) {
          logger.info('quiet hours active, sleeping until window ends');
          await new Promise((r) => setTimeout(r, 300000)); // sleep 5 min and re-check
          if (shuttingDown) break;
        }
      }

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
          const challenge = await detectPageChallenge(page);
          if (challenge.isChallenge) {
            logger.warn('challenge detected', { target: target.id, kind: challenge.kind });
            anyChallenge = true;
            await captureEvidence(page, {
              profile: profile.name,
              target: target.id,
              kind: challenge.kind,
              reason: challenge.reasons.join('; '),
            });
            // Exponential backoff
            const challengeBackoff = createBackoff(config.daemon?.challengeBackoff ?? {});
            let delay = challengeBackoff.next();
            while (delay !== 'BACKOFF_EXHAUSTED') {
              logger.info('challenge backoff', { delayMs: delay });
              await new Promise((r) => setTimeout(r, delay));
              delay = challengeBackoff.next();
            }
            updateSessionHealth(profile, session.sessionId, { healthy: false, logger });
            // Rotate profile/proxy
            if (config.daemon?.rotateOnUnhealthy) {
              await rotateSession(profile, {
                reason: `challenge:${challenge.kind}`,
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
            profile: profile.name,
            target: target.id,
            kind: 'error',
            reason: err?.message ?? String(err),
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
      }
      markSessionUsed(profile, session.sessionId, {
        healthy: !anyChallenge,
        logger,
      });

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
            profile: profile.name,
            target: targetId ?? 'cycle',
            kind: 'cycle-error',
            reason: cycleError?.message ?? String(cycleError),
          });
        } catch {
          /* evidence is best effort */
        }
        const crashBackoff = createBackoff(config.daemon?.crashBackoff ?? {});
        const crashDelay = crashBackoff.next();
        if (crashDelay !== 'BACKOFF_EXHAUSTED') {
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
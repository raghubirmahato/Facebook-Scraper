/**
 * daemon — 24/7 supervisor: target cycles, checkpoints, watchdog, challenge handling.
 *
 * Usage: daemon [--profile <name>] [--max-cycles <n>] [--json]
 */
import { chromium } from 'playwright';
import { pathExists, projectRoot, readJsonFile, writeJsonFile, ensureDir } from '../util/paths.js';
import { launchStealthContext, resolveSession } from '../stealth/launch.js';
import { runExtractors, useExtractors } from '../scraper/extractors/index.js';
import { attachGraphqlInterceptor } from '../scraper/graphql/interceptor.js';
import { classifyResponse, detectPageChallenge } from '../daemon/challenge.js';
import { createBackoff, BackoffExhausted } from '../daemon/backoff.js';
import { captureEvidence, pruneEvidence } from '../daemon/evidence.js';
import { createHealthStoreForProfile, markSessionUsed, updateSessionHealth, rotateSession } from '../session/store.js';
import { createProxyRotatorFromConfig } from '../daemon/proxy-rotation.js';
import { RateLimiter, QuietHours } from '../rate/index.js';
import { createLogger } from '../logger.js';
import { ConfigError } from '../config.js';

const HEARTBEAT_FILE = '.hackdev/daemon-heartbeat';

/**
 * @param {object} ctx CLI context
 * @returns {Promise<number>} process exit code
 */
export async function run(ctx) {
  const { config, logger, json, profile, argv } = ctx;

  const maxCycles = argv.findIndex((a) => a === '--max-cycles') >= 0 ? parseInt(argv[argv.indexOf('--max-cycles') + 1], 10) : config.daemon?.maxCycles ?? 0;
  const targetId = argv.findIndex((a) => a === '--target') >= 0 ? argv[argv.indexOf('--target') + 1] : null;

  // Resolve session + health store
  const session = await resolveSession(profile, config);
  const healthStore = createHealthStoreForProfile(profile, config);
  const proxyRotator = createProxyRotatorFromConfig(config, profile);
  const rateLimiter = new RateLimiter(config.rateLimit, { clock: Date.now });
  const quietHours = config.quietHours?.enabled ? new QuietHours(config.quietHours) : null;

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
  let browser = null;
  let context = null;
  let page = null;
  let closeBrowser = null;

  const writeHeartbeat = async () => {
    try {
      writeJsonFile(HEARTBEAT_FILE, { pid: process.pid, cycle, timestamp: new Date().toISOString() });
    } catch {}
  };

  const launchFresh = async () => {
    if (closeBrowser) await closeBrowser();
    const res = await launchStealthContext(session, {
      headless: true,
      stealth: true,
      profileUserDataDir: profile.userDataDir,
    });
    browser = res.browser;
    context = res.context;
    closeBrowser = res.close;
    page = await context.newPage();
  };

  await launchFresh();

  try {
    while (!shuttingDown && (maxCycles === 0 || cycle < maxCycles)) {
      cycle++;
      logger.info('daemon cycle start', { cycle });
      await writeHeartbeat();

      // Check quiet hours
      if (quietHours && quietHours.isQuiet(Date.now())) {
        const waitMs = quietHours.waitUntilQuietEnds(Date.now());
        logger.info('quiet hours active, sleeping', { waitMs });
        await new Promise((r) => setTimeout(r, waitMs));
        if (shuttingDown) break;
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
        if (!one.profiles || one.profiles.includes(profile.name)) {
          // proceed
        } else {
          logger.warn('target filtered by profile', { target: targetId, profile: profile.name });
          await new Promise((r) => setTimeout(r, config.daemon?.cycleDelayMs ?? 30000));
          continue;
        }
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
          maxRecords: config.daemon?.perRunBudget ?? 200,
        });

        try {
          await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: 45000 });

          // Challenge detection
          const challenge = await detectPageChallenge(page);
          if (challenge.isChallenge) {
            logger.warn('challenge detected', { target: target.id, kind: challenge.kind });
            anyChallenge = true;
            await captureEvidence(page, profile.name, target.id, 'challenge', logger);
            // Backoff
            const challengeBackoff = createBackoff(config.daemon?.challengeBackoff);
            let delay = challengeBackoff.next();
            while (delay !== 'BACKOFF_EXHAUSTED') {
              logger.info('challenge backoff', { delayMs: delay });
              await new Promise((r) => setTimeout(r, delay));
              delay = challengeBackoff.next();
            }
            healthStore.recordChallenge({ cooldownOverride: config.daemon?.cooldownMs });
            // Rotate profile/proxy
            if (config.daemon?.rotateOnUnhealthy) {
              await rotateSession(session, profile, config, healthStore);
              await launchFresh();
            }
            interceptor.detach();
            break; // end this cycle
          }

          // Extract
          const domRecords = await runExtractors(page, target, { logger });
          const graphqlRecords = interceptor.flush();
          const merged = await useExtractors(page, target, { logger, domRecords, graphqlRecords, dedupe: true });
          cycleRecords.push(...merged);

          interceptor.detach();

          // Write checkpoint
          if (target.incremental && merged.length > 0) {
            const outDir = path.join(projectRoot(), 'out', profile.name);
            await ensureDir(outDir);
            const checkpointPath = path.join(outDir, `.checkpoint-${target.id}.json`);
            writeJsonFile(checkpointPath, {
              targetId: target.id,
              lastCursor: merged[merged.length - 1].data?.timestamp ?? null,
              timestamp: new Date().toISOString(),
            });
          }

          // Polite delay
          await page.waitForTimeout(1000 + Math.random() * 2000);
        } catch (err) {
          interceptor.detach();
          logger.error('target error', { target: target.id, error: err });
          await captureEvidence(page, profile.name, target.id, 'error', logger);
          healthStore.recordChallenge(); // treat as challenge for backoff
          break;
        }
      }

      // Write output for this cycle
      if (cycleRecords.length > 0) {
        const outDir = path.join(projectRoot(), 'out', profile.name);
        await ensureDir(outDir);
        const runId = new Date().toISOString().replace(/[:.]/g, '-');
        const jsonlPath = path.join(outDir, `run-${runId}.jsonl`);
        const manifestPath = path.join(outDir, `run-${runId}.manifest.json`);

        for (const record of cycleRecords) {
          await import('../util/paths.js').then((m) => m.appendJsonLines(jsonlPath, record));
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
        healthStore.recordSuccess();
      }
      markSessionUsed(session, profile, config, { lastCycle: cycle, records: cycleRecords.length });

      // Prune evidence
      if (config.evidence?.retainDays) {
        await pruneEvidence(config.evidence.dir, config.evidence.retainDays, logger);
      }

      // Cycle delay
      const cycleDelay = config.daemon?.cycleDelayMs ?? 30000;
      logger.debug('cycle delay', { delayMs: cycleDelay });
      await new Promise((r) => setTimeout(r, cycleDelay));
    }

    logger.info('daemon finished', { cycles: cycle });
    return 0;
  } catch (err) {
    logger.error('daemon fatal error', { error: err });
    return 1;
  } finally {
    if (closeBrowser) await closeBrowser();
    await rateLimiter.close();
    await healthStore.close();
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
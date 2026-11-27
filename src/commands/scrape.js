/**
 * scrape — harvest configured targets once (JSONL + CSV + manifest).
 *
 * Usage: scrape [--profile <name>] [--target <id>] [--force] [--dry-run] [--json]
 *
 * Incremental behaviour
 * ---------------------
 * Each target has a checkpoint under `<stateDir>/checkpoints/target-<id>.json` holding the keys
 * (`type:id`) already exported plus the last cursor. A normal run exports only NEW records; `--force`
 * ignores the checkpoint and re-exports everything. The manifest reports both counts, so an
 * incremental run is auditable.
 *
 * Transient navigation failures are retried with jittered exponential backoff (`gotoWithRetry`);
 * fatal errors (bad URL, challenge redirect) are not retried.
 */
import path from 'node:path';
import {
  ensureDir,
  writeJsonFile,
  appendJsonLines,
} from '../util/paths.js';
import {
  launchStealthContext,
  resolveSession,
} from '../stealth/launch.js';
import { useExtractors } from '../scraper/extractors/index.js';
import { attachGraphqlInterceptor } from '../scraper/graphql/interceptor.js';
import {
  loadCheckpoint,
  saveCheckpoint,
  filterNew,
  rememberKeys,
} from '../scraper/checkpoint.js';
import { gotoWithRetry } from '../util/retry.js';
import { ConfigError } from '../config.js';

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

/** Flatten one canonical record into a CSV cell (JSON for objects, empty for null). */
function csvCell(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return JSON.stringify(value).replace(/"/g, '""');
  return String(value).replace(/"/g, '""');
}

/**
 * @param {object} ctx CLI context
 * @returns {Promise<number>} process exit code
 */
export async function run(ctx) {
  const { config, logger, json, profile, argv } = ctx;

  const targetId = argv.findIndex((a) => a === '--target') >= 0 ? argv[argv.indexOf('--target') + 1] : null;
  const force = argv.includes('--force');
  const dryRun = argv.includes('--dry-run');

  const targets = (config.targets || []).filter((t) => t.enabled !== false);
  if (targetId) {
    const one = targets.find((t) => t.id === targetId);
    if (!one) throw new ConfigError(`target not found: ${targetId}`, { field: 'target' });
    if (one.profiles && !one.profiles.includes(profile.name)) {
      logger.warn('target filtered by profile', { target: targetId, profile: profile.name });
      return 0;
    }
  }

  if (targets.length === 0) {
    logger.warn('no enabled targets in config');
    return 0;
  }

  const session = await resolveSession(profile, {});
  // Merge profile config with the session record: the launch needs userDataDir/browser/fingerprint
  // (from the profile) plus the persisted seed/fingerprintHash (from the session record).
  const launchTarget = { ...profile, ...session };
  const { browser, context, close } = await launchStealthContext(launchTarget, {
    headless: true,
    stealth: true,
    profileUserDataDir: profile.userDataDir,
  });

  const page = await context.newPage();
  let allFresh = [];
  let skippedTotal = 0;
  const perTarget = [];

  try {
    // Attach GraphQL interceptor once; it is drained after each target.
    const interceptor = attachGraphqlInterceptor(page, {
      baseUrl: config.baseUrl,
      graphqlPathPrefix: config.graphqlPathPrefix,
      logger: logger.child({ component: 'graphql' }),
    });

    for (const target of targets) {
      if (targetId && target.id !== targetId) continue;
      if (target.profiles && !target.profiles.includes(profile.name)) continue;

      logger.info('scraping target', { id: target.id, kind: target.kind, url: target.url });

      // Load the resume index unless the operator forces a full re-export.
      const checkpoint = force ? null : loadCheckpoint(profile.checkpointDir, target.id, { logger });
      const keys = checkpoint?.keys ?? new Set();

      await gotoWithRetry(page, target.url, {
        logger: logger.child({ component: 'nav' }),
        timeout: config.browser?.timeoutMs ?? 45000,
      });

      // Run the DOM extractors for this target kind and merge them with the GraphQL interception.
      const glue = useExtractors({
        page,
        target: target.id,
        profileId: profile.name,
        baseUrl: config.baseUrl,
        graphql: interceptor,
        logger,
      });
      const runAll = await glue.runAll({ extractors: extractorsForKind(target.kind) });
      logger.debug('dom extractor results', {
        target: target.id,
        runs: runAll.results.length,
        count: runAll.results.reduce((total, entry) => total + entry.records.length, 0),
      });

      // Merge DOM + GraphQL into one record per (type, id).
      const merged = await glue.flush();

      // Keep only records this target has not exported before.
      const { fresh, skipped, addedKeys } = filterNew(merged, keys);
      skippedTotal += skipped;
      allFresh.push(...fresh);

      perTarget.push({
        id: target.id,
        kind: target.kind,
        merged: merged.length,
        fresh: fresh.length,
        skipped,
      });

      // Persist the resume index (dry runs keep the previous checkpoint untouched).
      if (!dryRun && (!force || merged.length > 0)) {
        rememberKeys(keys, addedKeys);
        const lastCursor = merged.length > 0
          ? merged[merged.length - 1].data?.timestamp ?? null
          : checkpoint?.lastCursor ?? null;
        saveCheckpoint(profile.checkpointDir, target.id, { keys, lastCursor, logger });
      }

      // Polite delay between targets.
      if (!dryRun) {
        await page.waitForTimeout(1000 + Math.random() * 2000);
      }
    }

    interceptor.detach();

    // Write output. The manifest is written even for a zero-new-record run, so monitoring can tell
    // "no run happened" apart from "the run found nothing new"; JSONL/CSV are only created when there
    // is at least one fresh record.
    if (!dryRun) {
      const outDir = path.join(config.output.dir, profile.name);
      await ensureDir(outDir);

      const runId = new Date().toISOString().replace(/[:.]/g, '-');
      const jsonlPath = allFresh.length > 0 ? path.join(outDir, `run-${runId}.jsonl`) : null;
      const csvPath = allFresh.length > 0 && config.output?.formats?.includes('csv')
        ? path.join(outDir, `run-${runId}.csv`)
        : null;
      const manifestPath = path.join(outDir, `run-${runId}.manifest.json`);

      // JSONL: one canonical record per line.
      if (jsonlPath) {
        for (const record of allFresh) {
          appendJsonLines(jsonlPath, record);
        }
      }

      // CSV: flat columns; nested `data` is JSON-encoded so no information is lost.
      if (csvPath) {
        const headers = ['type', 'id', 'source', 'typename', 'profileId', 'target', 'parentId', 'url', 'capturedAt', 'data'];
        const lines = [headers.join(',')];
        for (const record of allFresh) {
          const row = headers.map((header) => `"${csvCell(record[header])}"`);
          lines.push(row.join(','));
        }
        writeJsonFile(csvPath, lines.join('\n') + '\n');
      }

      // Manifest: run totals plus per-target fresh/skipped counts.
      const manifest = {
        runId,
        profile: profile.name,
        targets: perTarget,
        recordCount: allFresh.length,
        skipped: skippedTotal,
        forced: force,
        timestamp: new Date().toISOString(),
        types: Object.fromEntries(
          Object.entries(
            allFresh.reduce((acc, record) => {
              acc[record.type] = (acc[record.type] || 0) + 1;
              return acc;
            }, {}),
          ).sort(([, a], [, b]) => b - a),
        ),
      };
      writeJsonFile(manifestPath, manifest);

      logger.info('scrape complete', {
        records: allFresh.length,
        skipped: skippedTotal,
        jsonlPath,
        csvPath,
        manifestPath,
      });
    }

    const report = {
      ok: true,
      profile: profile.name,
      targets: perTarget,
      recordCount: allFresh.length,
      skipped: skippedTotal,
      dryRun,
      forced: force,
      timestamp: new Date().toISOString(),
    };
    if (json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    return 0;
  } catch (err) {
    logger.error('scrape failed', { error: err });
    const report = { ok: false, error: err.message, profile: profile.name, timestamp: new Date().toISOString() };
    if (json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    return 1;
  } finally {
    await page.close().catch(() => {});
    await close();
  }
}

export const summary = 'Scrape the configured targets once (JSONL + CSV + manifest)';

export async function help() {
  return `
scrape [--profile <name>] [--target <id>] [--force] [--dry-run] [--json]

Runs the extractors against each enabled target (filtered by --target if given).
Outputs JSONL, CSV and a manifest to <output.dir>/<profile>/run-<timestamp>.*
- --force: ignore the resume checkpoint and re-export everything
- --dry-run: run extractors but write no output files and keep checkpoints untouched
- --json: print a summary JSON to stdout

Incremental runs export only records not already present in the target checkpoint
(<stateDir>/checkpoints/target-<id>.json); the manifest reports fresh vs skipped counts.
  `.trim();
}
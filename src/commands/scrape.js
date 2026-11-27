/**
 * scrape — harvest configured targets once (JSONL + CSV + manifest).
 *
 * Usage: scrape [--profile <name>] [--target <id>] [--force] [--dry-run] [--json]
 */
import { chromium } from 'playwright';
import { pathExists, projectRoot, readJsonFile, writeJsonFile, ensureDir, appendJsonLines } from '../util/paths.js';
import { launchStealthContext, resolveSession } from '../stealth/launch.js';
import { runExtractors, useExtractors } from '../scraper/extractors/index.js';
import { attachGraphqlInterceptor } from '../scraper/graphql/interceptor.js';
import { ConfigError } from '../config.js';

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
    if (!one.profiles || one.profiles.includes(profile.name)) {
      // proceed with this target only
    } else {
      logger.warn('target filtered by profile', { target: targetId, profile: profile.name });
      return 0;
    }
  }

  if (targets.length === 0) {
    logger.warn('no enabled targets in config');
    return 0;
  }

  const session = await resolveSession(profile, config);
  const { browser, context, close } = await launchStealthContext(session, {
    headless: true,
    stealth: true,
    profileUserDataDir: profile.userDataDir,
  });

  const page = await context.newPage();
  let allRecords = [];

  try {
    // Attach GraphQL interceptor
    const interceptor = attachGraphqlInterceptor(page, {
      baseUrl: config.baseUrl,
      graphqlPathPrefix: config.graphqlPathPrefix,
      logger: logger.child({ component: 'graphql' }),
      maxRecords: config.daemon?.perRunBudget ?? 200,
    });

    for (const target of targets) {
      if (targetId && target.id !== targetId) continue;
      if (target.profiles && !target.profiles.includes(profile.name)) continue;

      logger.info('scraping target', { id: target.id, kind: target.kind, url: target.url });

      // Navigate to target
      await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: 45000 });

      // Run DOM extractors
      const domRecords = await runExtractors(page, target, { logger, force });
      logger.debug('dom extractor results', { target: target.id, count: domRecords.length });

      // Drain GraphQL interceptor
      const graphqlRecords = interceptor.flush();
      logger.debug('graphql interceptor results', { target: target.id, count: graphqlRecords.length });

      // Merge DOM + GraphQL via useExtractors
      const merged = await useExtractors(page, target, {
        logger,
        domRecords,
        graphqlRecords,
        dedupe: true,
      });

      allRecords.push(...merged);

      // Checkpoint for incremental runs
      if (target.incremental && !dryRun) {
        const outDir = path.join(projectRoot(), 'out', profile.name);
        await ensureDir(outDir);
        const checkpointPath = path.join(outDir, `.checkpoint-${target.id}.json`);
        writeJsonFile(checkpointPath, {
          targetId: target.id,
          lastCursor: merged.length > 0 ? merged[merged.length - 1].data?.timestamp ?? null : null,
          timestamp: new Date().toISOString(),
        });
      }

      // Polite delay between targets
      if (!dryRun) {
        await page.waitForTimeout(1000 + Math.random() * 2000);
      }
    }

    interceptor.detach();

    // Write output
    if (!dryRun && allRecords.length > 0) {
      const outDir = path.join(projectRoot(), 'out', profile.name);
      await ensureDir(outDir);

      const runId = new Date().toISOString().replace(/[:.]/g, '-');
      const jsonlPath = path.join(outDir, `run-${runId}.jsonl`);
      const csvPath = path.join(outDir, `run-${runId}.csv`);
      const manifestPath = path.join(outDir, `run-${runId}.manifest.json`);

      // JSONL
      for (const record of allRecords) {
        appendJsonLines(jsonlPath, record);
      }

      // CSV - simple flattening
      if (config.output?.formats?.includes('csv')) {
        const headers = ['type', 'id', 'source', 'typename', 'profileId', 'target', 'parentId', 'url', 'capturedAt', 'data'];
        const csvLines = [headers.join(',')];
        for (const record of allRecords) {
          const row = headers.map((h) => {
            const val = record[h];
            if (typeof val === 'object') return JSON.stringify(val).replace(/"/g, '""');
            return String(val ?? '').replace(/"/g, '""');
          });
          csvLines.push('"' + row.join('","') + '"');
        }
        writeJsonFile(csvPath, csvLines.join('\n')); // writeJsonFile handles string
      }

      // Manifest
      const manifest = {
        runId,
        profile: profile.name,
        targets: targets.filter((t) => !targetId || t.id === targetId).map((t) => t.id),
        recordCount: allRecords.length,
        timestamp: new Date().toISOString(),
        types: Object.fromEntries(
          Object.entries(
            allRecords.reduce((acc, r) => {
              acc[r.type] = (acc[r.type] || 0) + 1;
              return acc;
            }, {})
          ).sort(([, a], [, b]) => b - a)
        ),
      };
      writeJsonFile(manifestPath, manifest);

      logger.info('scrape complete', { records: allRecords.length, jsonlPath, csvPath, manifestPath });
    }

    const report = {
      ok: true,
      profile: profile.name,
      targets: targets.filter((t) => !targetId || t.id === targetId).map((t) => t.id),
      recordCount: allRecords.length,
      dryRun,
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
Outputs JSONL, CSV and a manifest to out/<profile>/run-<timestamp>.*
- --force: bypass incremental checkpoints
- --dry-run: run extractors but do not write output files
- --json: print a summary JSON to stdout
  `.trim();
}
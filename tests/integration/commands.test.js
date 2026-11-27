/**
 * Integration tests for the CLI commands (`scrape`, `daemon`) over a loopback fixture server.
 *
 * This is the command-level counterpart of the extractor/interceptor browser tests: it proves the
 * WIRING end to end (config load -> session resolve -> stealth launch -> navigation -> extract ->
 * incremental filter -> JSONL/CSV/manifest -> checkpoint resume), with zero contact with facebook.com.
 *
 * Hermeticity: the config sets Chromium's `--host-resolver-rules` so every hostname except 127.0.0.1
 * fails locally, and the fixture server records every request host it sees. The test asserts that no
 * facebook.com request was made.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { loadConfig, resolveProfile } from '../../src/config.js';
import { createLogger } from '../../src/logger.js';
import { run as runScrape } from '../../src/commands/scrape.js';
import { run as runDaemon } from '../../src/commands/daemon.js';

const PROJECT_ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const FIXTURE_DIR = path.join(PROJECT_ROOT, 'fixtures', 'dom');

/** URL path -> fixture file. */
const ROUTES = new Map([
  ['/', 'profile.html'],
  ['/profile.html', 'profile.html'],
  ['/timeline.html', 'timeline.html'],
  ['/friends.html', 'friends.html'],
  ['/group.html', 'group.html'],
]);

/** Canonical GraphQL payload the fixture page fetches; exercises the interceptor path. */
const GRAPHQL_PAYLOAD = {
  data: {
    node: {
      __typename: 'User',
      id: '100001',
      name: 'Ada Operator',
      username: 'ada.operator',
      url: 'https://www.facebook.com/ada.operator',
      profile_picture: { uri: 'https://scontent.xx.fbcdn.net/avatar.jpg' },
      work: [{ name: 'Analytical Engines Ltd' }],
    },
    feed: {
      edges: [
        {
          node: {
            __typename: 'Story',
            id: 'post-901',
            message: { text: 'Loopback fixture post one' },
            creation_time: 1763000000,
            reaction_count: { count: 12 },
            comment_count: { total_count: 3 },
            share_count: { count: 1 },
          },
        },
        {
          node: {
            __typename: 'Story',
            id: 'post-902',
            message: { text: 'Loopback fixture post two' },
            creation_time: 1763000500,
            reaction_count: { count: 4 },
            comment_count: { total_count: 0 },
            share_count: { count: 0 },
          },
        },
      ],
    },
  },
};

/** The page served at /page-with-graphql.html fetches the GraphQL endpoint itself. */
const GRAPHQL_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Loopback feed</title></head>
<body><div role="feed"><div role="article">Loopback fixture post one</div></div>
<script>
fetch('/api/graphql/', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'q=test' })
  .then(function (r) { return r.json(); })
  .catch(function () {});
</script></body></html>`;

let server = null;
let origin = '';
let tmpRoot = '';
let config = null;
let profile = null;
let logger = null;
let configPath = '';

/** Hostnames the fixture server was asked for (the server only answers 127.0.0.1). */
const seenHosts = new Set();

function startServer() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(async (req, res) => {
      try {
        seenHosts.add(String(req.headers.host ?? '').split(':')[0]);
        const url = new URL(req.url, 'http://127.0.0.1');
        const route = ROUTES.get(url.pathname);
        if (route) {
          const body = await readFile(path.join(FIXTURE_DIR, route));
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(body);
          return;
        }
        if (url.pathname === '/page-with-graphql.html') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(GRAPHQL_PAGE);
          return;
        }
        if (url.pathname.startsWith('/api/graphql')) {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(GRAPHQL_PAYLOAD));
          return;
        }
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
      } catch (error) {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end(String(error?.message ?? error));
      }
    });
    srv.listen(0, '127.0.0.1', () => {
      server = srv;
      origin = `http://127.0.0.1:${srv.address().port}`;
      resolve();
    });
    srv.on('error', reject);
  });
}

/** Deep clone the committed template and point it at the loopback server and temp dirs. */
async function buildConfig(base) {
  const template = JSON.parse(await readFile(path.join(PROJECT_ROOT, 'config.example.json'), 'utf8'));
  const built = template;
  built.baseUrl = base;
  built.graphqlPathPrefix = '/api/graphql';
  delete built.envDefaults;
  delete built.proxyPool;
  built.log = { dir: path.join(tmpRoot, 'logs'), level: 'silent', maxBytes: 1048576, maxFiles: 2, console: false };
  built.output = { dir: path.join(tmpRoot, 'out'), formats: ['jsonl', 'csv'], manifest: true };
  built.evidence = { dir: path.join(tmpRoot, 'evidence'), screenshots: true, html: true, retainDays: 1 };
  built.browser = {
    headless: true,
    slowMo: 0,
    timeoutMs: 15000,
    channel: null,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
    viewport: { width: 1024, height: 768 },
  };
  built.daemon.cycleDelayMs = 1000; // config validation minimum; the cycle itself is fast
  built.daemon.rotateOnUnhealthy = false;
  built.daemon.maxCycles = 1;
  built.rateLimit.maxActionsPerHour = 500;
  built.rateLimit.tokensPerHour = 500;
  built.rateLimit.maxActionsPerDay = 500;
  built.rateLimit.perRunBudget = 100;
  built.quietHours.enabled = false;
  built.allowedPublicIps = [];
  built.profiles = [
    {
      name: 'primary',
      enabled: true,
      userDataDir: path.join(tmpRoot, 'profile'),
      proxy: null,
      notes: 'integration fixture profile',
      fingerprint: {
        gpuProfile: 'nvidia',
        seed: 'integration-seed-1',
        canvasNoise: true,
        audioNoise: true,
        webglMask: true,
        webrtcShield: true,
        baseHardening: true,
        userAgent: null,
        platform: 'Win32',
        languages: ['en-US', 'en'],
        locale: 'en-US',
        timezone: 'Asia/Katmandu',
        hardwareConcurrency: 8,
        deviceMemory: 8,
        screen: { width: 1024, height: 768, colorDepth: 24, devicePixelRatio: 1 },
      },
    },
  ];
  built.targets = [
    {
      id: 't-timeline',
      kind: 'timeline',
      url: `${base}/timeline.html`,
      label: 'timeline fixture',
      enabled: true,
      incremental: true,
      maxItems: 50,
      maxScrolls: 5,
      includeMedia: true,
    },
    {
      id: 't-graphql',
      kind: 'page',
      url: `${base}/page-with-graphql.html`,
      label: 'graphql fixture',
      enabled: true,
      incremental: true,
      maxItems: 50,
      maxScrolls: 5,
      includeMedia: false,
    },
  ];
  const target = path.join(tmpRoot, 'config.json');
  fs.writeFileSync(target, JSON.stringify(built, null, 2));
  return target;
}

/** Read every JSONL record written under the output dir. */
function readAllRecords() {
  const outDir = path.join(config.output.dir, 'primary');
  if (!fs.existsSync(outDir)) return [];
  const files = fs.readdirSync(outDir).filter((name) => name.endsWith('.jsonl'));
  const records = [];
  for (const file of files) {
    for (const line of fs.readFileSync(path.join(outDir, file), 'utf8').split('\n')) {
      if (line.trim() === '') continue;
      records.push(JSON.parse(line));
    }
  }
  return records;
}

/** Latest manifest written under the output dir. */
function latestManifest() {
  const outDir = path.join(config.output.dir, 'primary');
  const files = fs.readdirSync(outDir).filter((name) => name.endsWith('.manifest.json')).sort();
  return JSON.parse(fs.readFileSync(path.join(outDir, files[files.length - 1]), 'utf8'));
}

function clearOutputAndCheckpoints() {
  fs.rmSync(path.join(config.output.dir, 'primary'), { recursive: true, force: true });
  fs.rmSync(profile.checkpointDir, { recursive: true, force: true });
}

function makeCtx(argv) {
  return {
    command: 'scrape',
    argv,
    rest: argv,
    config,
    configPath,
    profileName: 'primary',
    profile,
    json: true,
    logger,
    root: PROJECT_ROOT,
    version: 'test',
  };
}

before(async () => {
  await startServer();
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-integration-'));
  configPath = await buildConfig(origin);
  config = loadConfig(configPath);
  profile = resolveProfile(config, 'primary');
  logger = createLogger({
    name: 'integration',
    dir: config.log.dir,
    level: 'silent',
    maxBytes: 1048576,
    maxFiles: 2,
    console: false,
    json: false,
    secrets: [],
  });
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('scrape runs end to end and writes JSONL + CSV + manifest', async () => {
  clearOutputAndCheckpoints();
  const code = await runScrape(makeCtx([]));
  assert.equal(code, 0, 'scrape must exit 0');

  const manifest = latestManifest();
  assert.ok(manifest.recordCount > 0, 'must export at least one record');
  assert.ok(Array.isArray(manifest.targets) && manifest.targets.length === 2, 'both fixture targets must run');
  assert.equal(manifest.skipped, 0, 'first run has no checkpoint to skip from');

  const records = readAllRecords();
  assert.ok(records.length >= 3, `expected several records, got ${records.length}`);
  const types = new Set(records.map((record) => record.type));
  assert.ok(types.has('post') || types.has('profile'), `unexpected record types: ${[...types].join(',')}`);

  const csvFile = fs.readdirSync(path.join(config.output.dir, 'primary')).find((name) => name.endsWith('.csv'));
  assert.ok(csvFile, 'CSV output must exist');
});

test('a second run is incremental: nothing new, everything skipped', async () => {
  const before = readAllRecords().length;
  const code = await runScrape(makeCtx([]));
  assert.equal(code, 0);
  const manifest = latestManifest();
  assert.equal(manifest.recordCount, 0, 'no new records on an unchanged rerun');
  assert.ok(manifest.skipped > 0, 'records must be skipped via the checkpoint');
  assert.equal(readAllRecords().length, before, 'no duplicate JSONL lines were appended');
});

test('--force re-exports even with a checkpoint present', async () => {
  const code = await runScrape(makeCtx(['--force']));
  assert.equal(code, 0);
  const manifest = latestManifest();
  assert.ok(manifest.recordCount > 0, 'forced run must export records again');
});

test('daemon completes one cycle, advances the checkpoint and writes a heartbeat', async () => {
  clearOutputAndCheckpoints();
  const statusFile = path.join(PROJECT_ROOT, '.hackdev', 'daemon-heartbeat');
  fs.rmSync(statusFile, { force: true });

  const code = await runDaemon(makeCtx(['--max-cycles', '1']));
  assert.equal(code, 0, 'daemon must exit cleanly after --max-cycles 1');

  assert.ok(fs.existsSync(statusFile), 'heartbeat file must be written');
  const heartbeat = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
  assert.equal(heartbeat.profile, 'primary');
  assert.equal(heartbeat.cycle, 1);

  const checkpointFile = path.join(profile.checkpointDir, 'target-t-timeline.json');
  assert.ok(fs.existsSync(checkpointFile), 'timeline checkpoint must exist after a cycle');

  const manifest = latestManifest();
  assert.ok(manifest.recordCount > 0, 'daemon must export fresh records');
});

test('no request ever reached facebook.com', () => {
  const facebookHosts = [...seenHosts].filter((host) => host === 'facebook.com' || host.endsWith('.facebook.com'));
  assert.deepEqual(facebookHosts, [], `facebook.com was contacted: ${facebookHosts.join(', ')}`);
});
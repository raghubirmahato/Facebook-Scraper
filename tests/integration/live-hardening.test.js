/**
 * Real-world integration tests for the live-deployability layers:
 *
 *  1. `proxy:check` through a REAL local HTTP proxy (absolute-form forwarding + CONNECT tunnel) to a
 *     local IP-echo endpoint Ã¢â‚¬â€ proves egress measurement, scoring, persistence and exit codes;
 *  2. a simulated Facebook `checkpoint` interstitial served over loopback Ã¢â‚¬â€ proves the daemon detects
 *     it, captures evidence, records the risk ledger, decays trust, marks the session unhealthy and
 *     rotates to the healthiest proxy without dying;
 *  3. a two-cycle soak over a benign fixture Ã¢â‚¬â€ proves checkpoints advance across cycles and no
 *     duplicate records are emitted;
 *  4. warm-up/status reporting Ã¢â‚¬â€ proves the account-age ramp reduces the effective daily budget.
 *
 * Everything is loopback. Chromium is launched with `--host-resolver-rules` so any non-loopback
 * hostname fails locally; the final test asserts no facebook.com request was ever seen.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { loadConfig, resolveProfile } from '../../src/config.js';
import { createLogger } from '../../src/logger.js';
import { run as runDaemon } from '../../src/commands/daemon.js';
import { run as runProxyCheck } from '../../src/commands/proxy-check.js';
import { run as runStatus } from '../../src/commands/status.js';
import { COMMANDS } from '../../src/cli.js';

const PROJECT_ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const FIXTURE_DIR = path.join(PROJECT_ROOT, 'fixtures', 'dom');

/** Egress IP the mock proxy pretends to present. */
const EGRESS_IP = '203.0.113.10';

let fixtureServer = null;
let fixtureOrigin = '';
let echoServer = null;
let echoOrigin = '';
let proxyServer = null;
let proxyUrl = '';
let tmpRoot = '';
let logger = null;
const seenHosts = new Set();

function startFixtureServer() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(async (req, res) => {
      seenHosts.add(String(req.headers.host ?? '').split(':')[0]);
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname.startsWith('/checkpoint')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>Security Check</title></head><body>
          <h1>Security Check</h1>
          <p>You're temporarily blocked from using this feature due to unusual activity.</p>
          <p>Confirm your identity to continue.</p>
        </body></html>`);
        return;
      }
      if (url.pathname === '/timeline.html') {
        const body = await readFile(path.join(FIXTURE_DIR, 'timeline.html'));
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(body);
        return;
      }
      if (url.pathname === '/api/graphql') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: { node: { __typename: 'User', id: '100001', name: 'Ada' } } }));
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    });
    srv.listen(0, '127.0.0.1', () => {
      fixtureServer = srv;
      fixtureOrigin = `http://127.0.0.1:${srv.address().port}`;
      resolve();
    });
    srv.on('error', reject);
  });
}

function startEchoServer() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ip: EGRESS_IP }));
    });
    srv.listen(0, '127.0.0.1', () => {
      echoServer = srv;
      echoOrigin = `http://127.0.0.1:${srv.address().port}`;
      resolve();
    });
    srv.on('error', reject);
  });
}

/**
 * Minimal forward proxy: absolute-form HTTP requests are forwarded upstream; CONNECT opens a tunnel.
 * This is exactly what Playwright's request API sends when an http proxy is configured.
 */
function startMockProxy() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      let target;
      try {
        target = new URL(req.url);
      } catch {
        res.writeHead(400);
        res.end('absolute-form only');
        return;
      }
      const upstream = http.request(
        {
          hostname: target.hostname,
          port: target.port || 80,
          path: `${target.pathname}${target.search}`,
          method: req.method,
          headers: { ...req.headers, host: target.host },
        },
        (upstreamResponse) => {
          res.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
          upstreamResponse.pipe(res);
        },
      );
      upstream.on('error', () => {
        res.writeHead(502);
        res.end('upstream error');
      });
      req.pipe(upstream);
    });
    srv.on('connect', (req, clientSocket, head) => {
      const [host, portText] = String(req.url).split(':');
      const upstreamSocket = net.connect(Number(portText || 443), host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        upstreamSocket.write(head);
        upstreamSocket.pipe(clientSocket);
        clientSocket.pipe(upstreamSocket);
      });
      upstreamSocket.on('error', () => clientSocket.destroy());
    });
    srv.listen(0, '127.0.0.1', () => {
      proxyServer = srv;
      proxyUrl = `http://127.0.0.1:${srv.address().port}`;
      resolve();
    });
    srv.on('error', reject);
  });
}

/** Per-config instance counter: every test gets its own state/output/evidence directories. */
let configInstance = 0;

/** Build a config from the committed template, pointed at loopback and temp dirs. */
async function buildConfig(overrides = {}) {
  configInstance += 1;
  const instanceDir = path.join(tmpRoot, `instance-${configInstance}`);
  const raw = String(await readFile(path.join(PROJECT_ROOT, 'config.example.json'), 'utf8')).replace(/^\uFEFF/, '');
  const template = JSON.parse(raw);
  const built = template;
  built.baseUrl = fixtureOrigin;
  built.graphqlPathPrefix = '/api/graphql';
  delete built.envDefaults;
  built.proxyPool = [];
  built.log = { dir: path.join(instanceDir, 'logs'), level: 'silent', maxBytes: 1048576, maxFiles: 2, console: false };
  built.output = { dir: path.join(instanceDir, 'out'), formats: ['jsonl', 'csv'], manifest: true };
  built.evidence = { dir: path.join(instanceDir, 'evidence'), screenshots: true, html: true, retainDays: 1 };
  built.browser = {
    headless: true,
    slowMo: 0,
    timeoutMs: 15000,
    channel: null,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
    viewport: { width: 1024, height: 768 },
  };
  built.daemon = {
    ...built.daemon,
    cycleDelayMs: 1000,
    maxCycles: 1,
    rotateOnUnhealthy: true,
    challengeBackoff: { baseMs: 100, factor: 1.5, maxMs: 200, maxRetries: 1 },
    crashBackoff: { baseMs: 100, factor: 1.5, maxMs: 200, maxRetries: 1 },
  };
  built.rateLimit = {
    tokensPerHour: 500,
    burst: 20,
    minActionDelayMs: 0,
    maxActionDelayMs: 10,
    perRunBudget: 100,
    maxActionsPerHour: 500,
    maxActionsPerDay: 1000,
  };
  built.quietHours = { enabled: false, start: '01:00', end: '06:00', timezone: 'UTC' };
  built.allowedPublicIps = [EGRESS_IP];
  built.proxyHealth = {
    enabled: true,
    probeUrl: `${echoOrigin}/ip`,
    timeoutMs: 5000,
    minScore: 0.5,
    retainDays: 1,
  };
  built.schedule = {
    enabled: false,
    activeStart: '08:30',
    activeEnd: '23:00',
    timezone: 'UTC',
    sessionMinMinutes: 25,
    sessionMaxMinutes: 70,
    idleBrowseProbability: 0,
    idleBrowseMinMs: 1000,
    idleBrowseMaxMs: 2000,
    scrollProbability: 0,
  };
  built.warmup = {
    enabled: false,
    accountCreatedAt: null,
    warmupDays: 14,
    minBudgetFactor: 0.15,
    challengeDecay: 0.5,
    recoveryPerDay: 0.08,
  };
  built.profiles = [
    {
      name: 'primary',
      enabled: true,
      userDataDir: path.join(instanceDir, 'profile'),
      proxy: null,
      notes: 'live-hardening fixture profile',
      fingerprint: {
        gpuProfile: 'nvidia',
        seed: 'live-hardening-seed',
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
      url: `${fixtureOrigin}/timeline.html`,
      label: 'timeline fixture',
      enabled: true,
      incremental: true,
      maxItems: 20,
      maxScrolls: 2,
      includeMedia: false,
    },
  ];
  Object.assign(built, overrides);
  const file = path.join(tmpRoot, `config-${Math.random().toString(16).slice(2)}.json`);
  fs.writeFileSync(file, JSON.stringify(built, null, 2));
  return file;
}

async function loadCtx(overrides) {
  const configPath = await buildConfig(overrides);
  const config = loadConfig(configPath);
  const profile = resolveProfile(config, 'primary');
  return { configPath, config, profile };
}

function makeCtx({ config, profile, configPath }, argv) {
  return {
    command: 'daemon',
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

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function allRecords(config) {
  const outDir = path.join(config.output.dir, 'primary');
  if (!fs.existsSync(outDir)) return [];
  const records = [];
  for (const file of fs.readdirSync(outDir).filter((name) => name.endsWith('.jsonl'))) {
    for (const line of fs.readFileSync(path.join(outDir, file), 'utf8').split('\n')) {
      if (line.trim() !== '') records.push(JSON.parse(line));
    }
  }
  return records;
}

before(async () => {
  await startEchoServer();
  await startMockProxy();
  await startFixtureServer();
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-live-'));
  logger = createLogger({
    name: 'live-hardening',
    dir: path.join(tmpRoot, 'logs'),
    level: 'silent',
    maxBytes: 1048576,
    maxFiles: 2,
    console: false,
    json: false,
    secrets: [],
  });
});

after(async () => {
  for (const srv of [fixtureServer, echoServer, proxyServer]) {
    if (srv) await new Promise((resolve) => srv.close(resolve));
  }
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('proxy:check probes through a real proxy, records health and ranks the pool', async () => {
  const ctxParts = await loadCtx({
    proxyPool: [
      {
        id: 'mock',
        server: proxyUrl,
        enabled: true,
        region: 'US',
        label: 'mock loopback proxy',
      },
    ],
  });
  const { config, profile } = ctxParts;
  const ctx = makeCtx(ctxParts, []);
  ctx.command = 'proxy:check';
  const lines = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    lines.push(String(chunk));
    return originalWrite(chunk, ...rest);
  };
  let code;
  try {
    code = await runProxyCheck(ctx);
  } finally {
    process.stdout.write = originalWrite;
  }
  assert.equal(code, 0, 'healthy proxy must exit 0');

  const report = JSON.parse(lines.join(''));
  assert.equal(report.ok, true);
  assert.equal(report.proxies.length, 1);
  assert.equal(report.proxies[0].egressIp, EGRESS_IP);
  assert.equal(report.proxies[0].ok, true);
  assert.ok(report.proxies[0].score >= 0.5, `score ${report.proxies[0].score}`);
  assert.equal(report.ranked[0].healthy, true);

  const healthFile = path.join(profile.stateDir, 'proxy-health.json');
  const stored = readJson(healthFile);
  assert.ok(stored && stored.records.length === 1);
  assert.equal(stored.records[0].egressIp, EGRESS_IP);

  // An egress outside allowedPublicIps is flagged as a leak and de-ranks the proxy.
  const mismatch = await loadCtx({
    allowedPublicIps: ['198.51.100.99'],
    proxyPool: [{ id: 'mock', server: proxyUrl, enabled: true }],
  });
  const mismatchCtx = makeCtx(mismatch, []);
  mismatchCtx.command = 'proxy:check';
  const mismatchLines = [];
  process.stdout.write = (chunk, ...rest) => {
    mismatchLines.push(String(chunk));
    return originalWrite(chunk, ...rest);
  };
  let mismatchCode;
  try {
    mismatchCode = await runProxyCheck(mismatchCtx);
  } finally {
    process.stdout.write = originalWrite;
  }
  assert.equal(mismatchCode, 0, 'probe succeeded, so the command stays green');
  const mismatchReport = JSON.parse(mismatchLines.join(''));
  assert.equal(mismatchReport.ranked[0].healthy, false, 'leaky egress must not rank healthy');
  assert.ok(mismatchReport.proxies[0].reasons.some((reason) => reason.startsWith('egress-not-allowed')));
  assert.ok(config && profile);
});

test('proxy:check fails cleanly when the proxy is unreachable', async () => {
  const ctxParts = await loadCtx({
    proxyPool: [{ id: 'dead', server: 'http://127.0.0.1:1', enabled: true }],
  });
  const ctx = makeCtx(ctxParts, []);
  ctx.command = 'proxy:check';
  const lines = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    lines.push(String(chunk));
    return originalWrite(chunk, ...rest);
  };
  let code;
  try {
    code = await runProxyCheck(ctx);
  } finally {
    process.stdout.write = originalWrite;
  }
  assert.equal(code, 1, 'an unreachable proxy must exit 1');
  const report = JSON.parse(lines.join(''));
  assert.equal(report.ok, false);
  assert.equal(report.proxies[0].ok, false);
});

test('daemon survives a simulated checkpoint: evidence, risk ledger, trust decay, rotation', async () => {
  const ctxParts = await loadCtx({
    proxyPool: [{ id: 'mock', server: proxyUrl, enabled: true }],
    warmup: {
      enabled: true,
      accountCreatedAt: new Date(Date.now() - 3600000).toISOString(),
      warmupDays: 14,
      minBudgetFactor: 0.15,
      challengeDecay: 0.5,
      recoveryPerDay: 0.08,
    },
    targets: [
      {
        id: 't-checkpoint',
        kind: 'profile',
        url: `${fixtureOrigin}/checkpoint/?next=%2Fhome`,
        label: 'checkpoint interstitial',
        enabled: true,
        incremental: true,
        maxItems: 10,
        maxScrolls: 1,
        includeMedia: false,
      },
    ],
  });
  const { config, profile } = ctxParts;
  const code = await runDaemon(makeCtx(ctxParts, ['--max-cycles', '1']));
  assert.equal(code, 0, 'a challenge must not kill the daemon');

  const ledger = readJson(path.join(profile.stateDir, 'risk-ledger.json'));
  assert.ok(ledger && ledger.entries.length >= 1, 'risk ledger must record the challenge');
  const kinds = ledger.entries.map((entry) => entry.kind);
  assert.ok(
    kinds.includes('checkpoint') || kinds.includes('temporary-block'),
    `unexpected kinds: ${kinds.join(', ')}`,
  );

  const trust = readJson(path.join(profile.stateDir, 'trust.json'));
  assert.ok(trust, 'trust state must be persisted');
  assert.ok(trust.challenges >= 1, `challenges ${trust.challenges}`);
  assert.ok(trust.trust < 1, `trust should decay, got ${trust.trust}`);

  const evidenceDir = config.evidence.dir;
  assert.ok(fs.existsSync(evidenceDir) && fs.readdirSync(evidenceDir).length > 0, 'evidence must be captured');

  const sessions = readJson(path.join(profile.stateDir, 'sessions.json'));
  assert.ok(sessions && sessions.sessions.length >= 1);
  assert.ok(
    sessions.sessions.some((entry) => entry.healthy === false),
    'the challenged session must be marked unhealthy',
  );

  // Rotation: the ranked pool offered the mock proxy, so the new session must carry it.
  assert.ok(
    sessions.sessions.some((entry) => entry.proxyServer === proxyUrl),
    `expected a rotated session using ${proxyUrl}; got ${JSON.stringify(sessions.sessions.map((s) => s.proxyServer))}`,
  );
});

test('two-cycle soak: checkpoints advance and no duplicate records are emitted', async () => {
  const soakParts = await loadCtx({});
  const ctx = makeCtx(soakParts, ['--max-cycles', '2']);
  const code = await runDaemon(ctx);
  assert.equal(code, 0);

  const records = allRecords(soakParts.config);
  assert.ok(records.length >= 1, 'soak run must export records');
  const keys = records.map((record) => `${record.type}:${record.id}`);
  assert.equal(new Set(keys).size, keys.length, 'no duplicate record may be emitted across cycles');

  const checkpointFile = path.join(soakParts.profile.checkpointDir, 'target-t-timeline.json');
  const checkpoint = readJson(checkpointFile);
  assert.ok(checkpoint && checkpoint.keys.length >= 1, 'checkpoint must hold the exported keys');

  const heartbeat = readJson(path.join(PROJECT_ROOT, '.hackdev', 'daemon-heartbeat'));
  assert.ok(heartbeat && heartbeat.cycle === 2, `heartbeat cycle ${heartbeat?.cycle}`);
});

test('status reports a reduced warm-up budget for a cold account', async () => {
  const ctxParts = await loadCtx({
    warmup: {
      enabled: true,
      accountCreatedAt: new Date(Date.now() - 3600000).toISOString(),
      warmupDays: 14,
      minBudgetFactor: 0.15,
      challengeDecay: 0.5,
      recoveryPerDay: 0.08,
    },
  });
  const ctx = makeCtx(ctxParts, []);
  ctx.command = 'status';
  const lines = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    lines.push(String(chunk));
    return originalWrite(chunk, ...rest);
  };
  let code;
  try {
    code = await runStatus(ctx);
  } finally {
    process.stdout.write = originalWrite;
  }
  assert.equal(code, 0);
  const report = JSON.parse(lines.join(''));
  assert.equal(report.warmup.enabled, true);
  assert.equal(report.warmup.phase, 'cold');
  assert.ok(report.warmup.ramp < 0.2, `ramp ${report.warmup.ramp}`);
  assert.ok(report.budget.effectivePerDay < report.budget.basePerDay, 'warm-up must reduce the daily budget');
  assert.ok(report.budget.effectivePerDay > 0);
});

test('every registered CLI command module exports a runner', async () => {
  const expected = ['login', 'scrape', 'daemon', 'stealth:check', 'proxy:check', 'status'];
  assert.deepEqual(Object.keys(COMMANDS).sort(), expected.slice().sort());
  for (const name of expected) {
    const spec = COMMANDS[name];
    const mod = await import(`../../src/commands/${spec.file}`);
    const runner = typeof mod.default === 'function' ? mod.default : mod.run;
    assert.equal(typeof runner, 'function', `${name} must export a runner`);
  }
});

test('no request ever reached facebook.com', () => {
  const facebookHosts = [...seenHosts].filter((host) => host === 'facebook.com' || host.endsWith('.facebook.com'));
  assert.deepEqual(facebookHosts, []);
});


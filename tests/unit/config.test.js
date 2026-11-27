/**
 * Unit tests for src/config.js: `${ENV:...}` interpolation, strict validation, defaults,
 * per-profile resolution and secret redaction.
 *
 * No browser, no network. Temp configs live under out/tests/ (gitignored).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  ConfigError,
  DEFAULT_RATE_LIMIT,
  GPU_PROFILES,
  collectSecretValues,
  interpolateEnv,
  isSecretKey,
  loadConfig,
  mergeRateLimit,
  redact,
  redactText,
  resolveConfigPath,
  resolveProfile,
  validateConfig,
} from '../../src/config.js';
import { ensureDir, fromRoot, projectRoot, readJsonFile, writeJsonAtomic } from '../../src/util/paths.js';

const ROOT = projectRoot();
const TMP = path.join(ROOT, 'out', 'tests', `config-${process.pid}`);

let counter = 0;

function tmpConfig(label, value) {
  ensureDir(TMP);
  counter += 1;
  const file = path.join(TMP, `${label}-${counter}.json`);
  writeJsonAtomic(file, value);
  return file;
}

/** Minimal valid config; `overrides` replaces top-level keys wholesale. */
function minimal(overrides = {}) {
  return {
    profiles: [{ name: 'alpha', fingerprint: { gpuProfile: 'nvidia', seed: 'seed-alpha' } }],
    ...overrides,
  };
}

/** @returns {Error} the error thrown by fn (fails the test when nothing throws) */
function captureError(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail('expected the call to throw, but it returned');
}

test('loads the shipped config.example.json with two profiles', () => {
  const config = loadConfig(fromRoot('config.example.json'), { env: {} });

  assert.equal(config.profiles.length, 2);
  assert.deepEqual(
    config.profiles.map((profile) => profile.name),
    ['primary', 'backup'],
  );
  assert.ok(config.meta.source.endsWith('config.example.json'));
  // The proxied profile takes its password from ${ENV:FB_PROXY_PASSWORD}.
  assert.equal(config.profiles[1].proxy.password, 'REPLACE_WITH_REAL_SECRET');
  assert.equal(config.profiles[0].proxy, null, 'first profile is proxyless');
  assert.equal(config.profiles[0].fingerprint.gpuProfile, 'nvidia');
  assert.equal(config.profiles[1].fingerprint.gpuProfile, 'intel');
  assert.equal(config.targets.length, 2);
  // Resolving from envDefaults must be reported, never silent.
  assert.equal(config.meta.warnings.length, 3);
  assert.match(config.meta.warnings[0], /FB_PROXY_PASSWORD resolved from envDefaults/);
});

test('applies defaults to a minimal config', () => {
  const config = validateConfig(minimal(), { source: 'inline' });

  assert.equal(config.version, 1);
  assert.equal(config.baseUrl, 'https://www.facebook.com');
  assert.equal(config.graphqlPathPrefix, '/api/graphql');
  assert.deepEqual(config.rateLimit, { ...DEFAULT_RATE_LIMIT });
  assert.equal(config.quietHours.enabled, false);
  assert.equal(config.browser.headless, true);
  assert.equal(config.auth.detectCookie, 'c_user');
  assert.equal(config.log.level, 'info');
  assert.deepEqual(config.output.formats, ['jsonl', 'csv']);
  assert.deepEqual(config.targets, []);
  assert.deepEqual(config.allowedPublicIps, []);
  assert.deepEqual(config.proxyPool, []);

  // Directories are absolute so no consumer joins paths itself.
  assert.ok(path.isAbsolute(config.log.dir));
  assert.ok(path.isAbsolute(config.output.dir));
  assert.ok(path.isAbsolute(config.evidence.dir));
  assert.ok(config.log.dir.endsWith('logs'));

  const profile = config.profiles[0];
  assert.equal(profile.enabled, true);
  assert.ok(path.isAbsolute(profile.userDataDir));
  assert.ok(profile.userDataDir.endsWith(path.join('profiles', 'alpha')));
  assert.equal(profile.stateDir, path.join(profile.userDataDir, '.state'));
  assert.equal(profile.fingerprint.canvasNoise, true);
  assert.equal(profile.fingerprint.audioNoise, true);
  assert.equal(profile.fingerprint.seed, 'seed-alpha');
  assert.deepEqual(profile.fingerprint.languages, ['en-US', 'en']);
});

test('every GPU profile value is accepted and an unknown one is rejected', () => {
  for (const gpuProfile of GPU_PROFILES) {
    const config = validateConfig(minimal({ profiles: [{ name: 'alpha', fingerprint: { gpuProfile } }] }));
    assert.equal(config.profiles[0].fingerprint.gpuProfile, gpuProfile);
  }

  const err = captureError(() =>
    validateConfig(minimal({ profiles: [{ name: 'alpha', fingerprint: { gpuProfile: 'amd' } }] }), {
      source: 'inline',
    }),
  );
  assert.ok(err instanceof ConfigError);
  assert.equal(err.name, 'ConfigError');
  assert.equal(err.code, 'CONFIG_INVALID');
  assert.equal(err.field, 'profiles[0].fingerprint.gpuProfile');
  assert.match(err.message, /profiles\[0\]\.fingerprint\.gpuProfile/);
  assert.match(err.message, /"amd"/);
  assert.match(err.message, /must be one of "nvidia", "intel", "apple"/);
});

test('rejects unknown keys with the offending field path', () => {
  const topLevel = captureError(() => validateConfig({ ...minimal(), protootype: true }));
  assert.match(topLevel.message, /protootype: unknown key/);

  const inProfile = captureError(() =>
    validateConfig(minimal({ profiles: [{ name: 'alpha', fingerprnt: {} }] })),
  );
  assert.equal(inProfile.field, 'profiles[0].fingerprnt');
  assert.match(inProfile.message, /unknown key/);

  const inFingerprint = captureError(() =>
    validateConfig(minimal({ profiles: [{ name: 'alpha', fingerprint: { canvas: true } }] })),
  );
  assert.equal(inFingerprint.field, 'profiles[0].fingerprint.canvas');
});

test('accepts free-form extension blocks on config, profile and target', () => {
  const config = validateConfig(
    minimal({
      profiles: [{ name: 'alpha', extensions: { anything: [1, 2, 3] } }],
      extensions: { selectors: { timeline: 'div[role=article]' } },
      targets: [{ id: 't1', url: 'https://www.facebook.com/NASA', extensions: { note: 'x' } }],
    }),
  );
  assert.deepEqual(config.extensions.selectors, { timeline: 'div[role=article]' });
  assert.deepEqual(config.profiles[0].extensions.anything, [1, 2, 3]);
  assert.deepEqual(config.targets[0].extensions, { note: 'x' });
});

test('resolves ${ENV:NAME} from the environment before envDefaults', () => {
  const file = tmpConfig('env', {
    envDefaults: { FB_TEST_PASSWORD: 'from-defaults' },
    profiles: [
      {
        name: 'alpha',
        proxy: { server: 'socks5://proxy.example.net:1080', username: 'u', password: '${ENV:FB_TEST_PASSWORD}' },
      },
    ],
  });

  const fromEnv = loadConfig(file, { env: { FB_TEST_PASSWORD: 'from-env' } });
  assert.equal(fromEnv.profiles[0].proxy.password, 'from-env');
  assert.deepEqual(fromEnv.meta.warnings, []);

  const fromDefaults = loadConfig(file, { env: {} });
  assert.equal(fromDefaults.profiles[0].proxy.password, 'from-defaults');
  assert.equal(fromDefaults.meta.warnings.length, 1);
});

test('rejects an unresolved ${ENV:...} placeholder with its field path', () => {
  const file = tmpConfig('missing-env', {
    profiles: [
      {
        name: 'alpha',
        proxy: { server: 'http://proxy.example.net:8080', password: '${ENV:FB_TEST_DEFINITELY_MISSING}' },
      },
    ],
  });

  const err = captureError(() => loadConfig(file, { env: {} }));
  assert.ok(err instanceof ConfigError);
  assert.equal(err.code, 'CONFIG_ENV_UNRESOLVED');
  assert.equal(err.field, 'profiles[0].proxy.password');
  assert.match(err.message, /FB_TEST_DEFINITELY_MISSING/);
  assert.ok(err.issues.length >= 1);
});

test('interpolateEnv handles embedded placeholders and multiple names', () => {
  const { value, used, issues } = interpolateEnv(
    { server: 'http://user:${ENV:PW}@host:8080', nested: ['${ENV:A}', 'plain'] },
    { env: { PW: 'p@ss', A: 'a' }, envDefaults: {} },
  );
  assert.deepEqual(issues, []);
  assert.equal(value.server, 'http://user:p@ss@host:8080');
  assert.deepEqual(value.nested, ['a', 'plain']);
  assert.deepEqual(
    used.map((entry) => [entry.name, entry.source]),
    [
      ['PW', 'env'],
      ['A', 'env'],
    ],
  );
  // Input is never mutated.
  assert.equal(typeof value, 'object');
});

test('interpolateEnv reports the field path of a missing variable', () => {
  const { issues } = interpolateEnv({ a: { b: ['${ENV:NOPE}'] } }, { env: {} });
  assert.equal(issues.length, 1);
  assert.equal(issues[0].field, 'a.b[0]');
  assert.match(issues[0].message, /NOPE/);
});

test('rejects duplicate profile names and out-of-range rate limits', () => {
  const dupes = captureError(() =>
    validateConfig({
      profiles: [{ name: 'alpha' }, { name: 'Alpha' }],
    }),
  );
  assert.equal(dupes.field, 'profiles[1].name');
  assert.match(dupes.message, /duplicate profile name/);

  const delays = captureError(() =>
    validateConfig(minimal({ rateLimit: { minActionDelayMs: 9000, maxActionDelayMs: 1000 } })),
  );
  assert.equal(delays.field, 'rateLimit.maxActionDelayMs');
  assert.match(delays.message, /rateLimit\.maxActionDelayMs: must be >= 9000/);

  const hourly = captureError(() =>
    validateConfig(minimal({ rateLimit: { tokensPerHour: 0 } })),
  );
  assert.match(hourly.message, /rateLimit\.tokensPerHour: must be >= 1/);
});

test('validates quiet hours windows', () => {
  const same = captureError(() =>
    validateConfig(minimal({ quietHours: { enabled: true, start: '02:00', end: '02:00' } })),
  );
  assert.match(same.message, /quietHours\.end/);
  assert.match(same.message, /must differ/);

  const bad = captureError(() => validateConfig(minimal({ quietHours: { start: '25:00' } })));
  assert.match(bad.message, /quietHours\.start: must be a 24-hour time/);

  const zone = captureError(() => validateConfig(minimal({ quietHours: { timezone: 'Mars/Olympus' } })));
  assert.match(zone.message, /quietHours\.timezone/);

  const ok = validateConfig(minimal({ quietHours: { enabled: true, start: '23:30', end: '06:15', timezone: 'Asia/Katmandu' } }));
  assert.equal(ok.quietHours.start, '23:30');
  assert.equal(ok.quietHours.timezone, 'Asia/Katmandu');

  // Weekday scoping works globally and as a per-profile override (mixed case is normalised).
  const withDays = validateConfig({
    quietHours: { enabled: true, start: '23:30', end: '06:15', days: ['mon', 'Tue'] },
    profiles: [{ name: 'alpha', quietHours: { days: ['SAT', 'sun'] } }],
  });
  assert.deepEqual(withDays.quietHours.days, ['MON', 'TUE']);
  assert.deepEqual(withDays.profiles[0].quietHours.days, ['SAT', 'SUN']);
  const mergedDays = resolveProfile(withDays, 'alpha').quietHours;
  assert.deepEqual(mergedDays.days, ['SAT', 'SUN']);
  assert.equal(mergedDays.start, '23:30');
  assert.equal(mergedDays.enabled, true);

  const badDay = captureError(() => validateConfig(minimal({ quietHours: { days: ['funday'] } })));
  assert.match(badDay.message, /quietHours\.days/);
});

test('validates targets: kind, URL, id uniqueness and profile filter', () => {
  const badKind = captureError(() =>
    validateConfig(minimal({ targets: [{ id: 't1', kind: 'feed', url: 'https://www.facebook.com/x' }] })),
  );
  assert.match(badKind.message, /targets\[0\]\.kind/);
  assert.match(badKind.message, /"profile", "friends", "timeline", "group", "page", "posts"/);

  const badUrl = captureError(() =>
    validateConfig(minimal({ targets: [{ id: 't1', url: 'javascript:alert(1)' }] })),
  );
  assert.match(badUrl.message, /targets\[0\]\.url/);

  const missingUrl = captureError(() => validateConfig(minimal({ targets: [{ id: 't1' }] })));
  assert.match(missingUrl.message, /targets\[0\]\.url: is required/);

  const dupe = captureError(() =>
    validateConfig(
      minimal({
        targets: [
          { id: 't1', url: 'https://www.facebook.com/a' },
          { id: 'T1', url: 'https://www.facebook.com/b' },
        ],
      }),
    ),
  );
  assert.match(dupe.message, /duplicate target id/);

  const unknownProfile = captureError(() =>
    validateConfig(minimal({ targets: [{ id: 't1', url: 'https://www.facebook.com/a', profiles: ['ghost'] }] })),
  );
  assert.match(unknownProfile.message, /references unknown profile "ghost"/);
});

test('validates proxy URLs and credential shape', () => {
  const noPort = captureError(() =>
    validateConfig(minimal({ profiles: [{ name: 'alpha', proxy: { server: 'http://proxy.example.net' } }] })),
  );
  assert.match(noPort.message, /must include an explicit port/);

  const badProtocol = captureError(() =>
    validateConfig(minimal({ profiles: [{ name: 'alpha', proxy: { server: 'ftp://proxy.example.net:21' } }] })),
  );
  assert.match(badProtocol.message, /unsupported protocol "ftp"/);

  const missingServer = captureError(() =>
    validateConfig(minimal({ profiles: [{ name: 'alpha', proxy: { username: 'u' } }] })),
  );
  assert.match(missingServer.message, /proxy\.server: is required/);

  const ok = validateConfig(
    minimal({ profiles: [{ name: 'alpha', proxy: { server: 'socks5://proxy.example.net:1080', username: 'u', password: 'p' } }] }),
  );
  assert.equal(ok.profiles[0].proxy.server, 'socks5://proxy.example.net:1080');
  assert.equal(ok.profiles[0].proxy.enabled, true);
});

test('validates fingerprint seeds, user agent and hardware fields', () => {
  const numericSeed = validateConfig(minimal({ profiles: [{ name: 'alpha', fingerprint: { seed: 42 } }] }));
  assert.equal(numericSeed.profiles[0].fingerprint.seed, '42');

  const emptySeed = captureError(() =>
    validateConfig(minimal({ profiles: [{ name: 'alpha', fingerprint: { seed: '   ' } }] })),
  );
  assert.match(emptySeed.message, /fingerprint\.seed/);

  const headlessUa = captureError(() =>
    validateConfig(
      minimal({
        profiles: [
          {
            name: 'alpha',
            fingerprint: {
              userAgent:
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36',
            },
          },
        ],
      }),
    ),
  );
  assert.match(headlessUa.message, /must not contain "Headless"/);

  const cores = captureError(() =>
    validateConfig(minimal({ profiles: [{ name: 'alpha', fingerprint: { hardwareConcurrency: 1 } }] })),
  );
  assert.match(cores.message, /hardwareConcurrency: must be >= 2/);

  const memory = captureError(() =>
    validateConfig(minimal({ profiles: [{ name: 'alpha', fingerprint: { deviceMemory: 7 } }] })),
  );
  assert.match(memory.message, /deviceMemory: must be one of 2, 4, 8, 16/);

  const language = captureError(() =>
    validateConfig(minimal({ profiles: [{ name: 'alpha', fingerprint: { languages: [''] } }] })),
  );
  assert.match(language.message, /fingerprint\.languages\[0\]/);
});

test('rejects a config without a usable profiles array', () => {
  for (const bad of [{}, { profiles: [] }, { profiles: 'alpha' }, { profiles: [null] }]) {
    const err = captureError(() => validateConfig(bad));
    assert.ok(err instanceof ConfigError, `expected ConfigError for ${JSON.stringify(bad)}`);
    assert.match(err.message, /profiles/);
  }
});

test('reports every problem in one ConfigError', () => {
  const err = captureError(() =>
    validateConfig({
      profiles: [{ name: 'alpha', fingerprint: { gpuProfile: 'amd', deviceMemory: 3 } }],
      rateLimit: { tokensPerHour: -1 },
      nope: 1,
    }),
  );
  assert.ok(err.issues.length >= 4, `expected at least 4 issues, got ${err.issues.length}`);
  const fields = err.issues.map((issue) => issue.field);
  assert.ok(fields.includes('profiles[0].fingerprint.gpuProfile'));
  assert.ok(fields.includes('profiles[0].fingerprint.deviceMemory'));
  assert.ok(fields.includes('rateLimit.tokensPerHour'));
  assert.ok(fields.includes('nope'));
});

test('loads a config with a UTF-8 BOM and rejects invalid JSON', () => {
  ensureDir(TMP);
  counter += 1;
  const bomFile = path.join(TMP, `bom-${counter}.json`);
  fs.writeFileSync(bomFile, `\uFEFF${JSON.stringify(minimal())}`, 'utf8');
  assert.equal(loadConfig(bomFile).profiles.length, 1);

  const brokenFile = path.join(TMP, `broken-${counter}.json`);
  fs.writeFileSync(brokenFile, '{ "profiles": [ }', 'utf8');
  const err = captureError(() => loadConfig(brokenFile));
  assert.equal(err.code, 'CONFIG_UNREADABLE');
  assert.match(err.message, /invalid JSON/);
});

test('a missing config file raises CONFIG_NOT_FOUND (exit code 2 in the CLI)', () => {
  const err = captureError(() => loadConfig(path.join(TMP, 'does-not-exist.json')));
  assert.ok(err instanceof ConfigError);
  assert.equal(err.code, 'CONFIG_NOT_FOUND');
});

test('resolveConfigPath honours an explicit path, then FB_SCRAPER_CONFIG, then the fallback', () => {
  const example = fromRoot('config.example.json');
  assert.equal(resolveConfigPath(example, { env: {} }), example);
  assert.equal(resolveConfigPath(undefined, { env: { FB_SCRAPER_CONFIG: example } }), example);

  const fallback = resolveConfigPath(undefined, { env: {} });
  assert.ok(fs.existsSync(fallback));
  assert.match(path.basename(fallback), /^config\.(json|example\.json)$/);

  const err = captureError(() => resolveConfigPath(undefined, { env: {}, root: path.join(TMP, 'empty-root') }));
  assert.equal(err.code, 'CONFIG_NOT_FOUND');
});

test('resolveProfile merges overrides and derives shared state paths', () => {
  const config = loadConfig(fromRoot('config.example.json'), { env: {} });

  const primary = resolveProfile(config, 'primary');
  assert.equal(primary.name, 'primary');
  assert.equal(primary.proxy, null);
  assert.deepEqual(primary.allowedPublicIps, ['203.0.113.10', '198.51.100.7']);
  assert.deepEqual(primary.rateLimit, { ...DEFAULT_RATE_LIMIT });
  assert.deepEqual(
    primary.targets.map((target) => target.id),
    ['page-nasa', 'profile-zuck'],
  );
  assert.equal(primary.sessionsFile, path.join(primary.stateDir, 'sessions.json'));
  assert.equal(primary.heartbeatFile, path.join(primary.stateDir, 'heartbeat.json'));
  assert.equal(primary.healthFile, path.join(primary.stateDir, 'health.json'));
  assert.equal(primary.checkpointDir, path.join(primary.stateDir, 'checkpoints'));
  assert.equal(primary.auth.storageStatePath, path.join(primary.stateDir, 'storage-state.json'));

  const backup = resolveProfile(config, 'backup');
  // Partial per-profile rate-limit override merges over the global bucket.
  assert.equal(backup.rateLimit.tokensPerHour, 90);
  assert.equal(backup.rateLimit.perRunBudget, 80);
  assert.equal(backup.rateLimit.burst, DEFAULT_RATE_LIMIT.burst);
  // Per-profile allowedPublicIps replaces the global list, and the target filter applies.
  assert.deepEqual(backup.allowedPublicIps, ['198.51.100.7']);
  assert.deepEqual(
    backup.targets.map((target) => target.id),
    ['page-nasa'],
  );
  assert.equal(backup.proxy.server, 'http://proxy-us-1.example.net:8080');
});

test('resolveProfile rejects an unknown or disabled profile name', () => {
  const config = validateConfig(minimal());
  const err = captureError(() => resolveProfile(config, 'ghost'));
  assert.ok(err instanceof ConfigError);
  assert.equal(err.code, 'CONFIG_PROFILE_NOT_FOUND');
  assert.match(err.message, /ghost/);
  assert.match(err.message, /available profiles: alpha/);
});

test('resolveProfile skips disabled targets', () => {
  const config = validateConfig(
    minimal({
      targets: [
        { id: 'on', url: 'https://www.facebook.com/a' },
        { id: 'off', url: 'https://www.facebook.com/b', enabled: false },
      ],
    }),
  );
  const profile = resolveProfile(config, 'alpha');
  assert.deepEqual(
    profile.targets.map((target) => target.id),
    ['on'],
  );
});

test('mergeRateLimit validates the merged result', () => {
  const merged = mergeRateLimit(DEFAULT_RATE_LIMIT, { tokensPerHour: 50 }, 'profiles[0].rateLimit');
  assert.equal(merged.tokensPerHour, 50);
  assert.equal(merged.maxActionsPerDay, DEFAULT_RATE_LIMIT.maxActionsPerDay);

  const err = captureError(() =>
    mergeRateLimit(DEFAULT_RATE_LIMIT, { minActionDelayMs: 9000 }, 'profiles[0].rateLimit'),
  );
  assert.ok(err instanceof ConfigError);
  assert.match(err.message, /profiles\[0\]\.rateLimit\.maxActionDelayMs/);
});

test('redact hides secrets without mutating the input', () => {
  const input = {
    profile: 'primary',
    proxy: { server: 'http://proxy:8080', username: 'user', password: 'hunter2' },
    auth: { detectCookie: 'c_user', exportStorageState: true },
    cookieJar: [{ name: 'c_user', value: '100001' }],
    envDefaults: { FB_PROXY_PASSWORD: 'hunter2' },
    list: ['keep', { token: 'abc123' }],
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    count: 7,
    flag: false,
    nothing: null,
  };

  const out = redact(input);
  assert.equal(out.proxy.password, '[REDACTED]');
  assert.equal(out.proxy.username, 'user');
  assert.equal(out.proxy.server, 'http://proxy:8080');
  // 'auth' itself is not a secret key: its non-secret children survive.
  assert.equal(out.auth.detectCookie, 'c_user');
  assert.equal(out.envDefaults, '[REDACTED]');
  assert.equal(out.list[1].token, '[REDACTED]');
  assert.equal(out.list[0], 'keep');
  assert.equal(out.createdAt, '2026-01-02T03:04:05.000Z');
  assert.equal(out.count, 7);
  assert.equal(out.flag, false);
  assert.equal(out.nothing, null);
  // A cookie jar (live session credentials) is redacted as a whole container.
  assert.equal(out.cookieJar, '[REDACTED]');

  // The source object is untouched.
  assert.equal(input.proxy.password, 'hunter2');
});

test('redact survives cycles, Errors, BigInts and deep nesting', () => {
  const cyclic = { name: 'loop' };
  cyclic.self = cyclic;
  const out = redact({ cyclic, err: new Error('boom token=abc123'), big: 10n, deep: { a: { b: { c: 1 } } } });
  assert.equal(out.cyclic.self, '[Circular]');
  assert.equal(out.err.name, 'Error');
  assert.equal(out.err.message, 'boom token=[REDACTED]');
  assert.equal(out.big, '10');
  assert.equal(out.deep.a.b.c, 1);
});

test('redact scrubs registered secret values and credential patterns from text', () => {
  const secrets = ['proxy-super-secret'];
  assert.equal(
    redactText('connecting through proxy-super-secret now', secrets),
    'connecting through [REDACTED] now',
  );
  assert.match(redactText('login?password=hunter2&x=1'), /password=\[REDACTED\]/);
  assert.equal(redactText('Authorization: Bearer abcdefghijklmnop'), 'Authorization: [REDACTED]');
  assert.equal(redactText('sent Bearer abcdefghijklmnop alone'), 'sent Bearer [REDACTED] alone');
  assert.equal(redactText('nothing to hide', secrets), 'nothing to hide');
  // A dotted field path is diagnostic context, not a credential: it must stay readable.
  assert.equal(
    redactText('profiles[1].proxy.password: export the real value'),
    'profiles[1].proxy.password: export the real value',
  );
});

test('isSecretKey matches secret-looking keys only', () => {
  for (const key of ['password', 'proxyPassword', 'apiKey', 'ACCESS_TOKEN', 'cookies', 'storageState', 'c_user']) {
    assert.equal(isSecretKey(key), true, `${key} should be secret`);
  }
  for (const key of ['username', 'server', 'detectCookie', 'profile', 'seed', 'userDataDir', 'auth']) {
    assert.equal(isSecretKey(key), false, `${key} should not be secret`);
  }
});

test('collectSecretValues gathers the literal secrets held by a config', () => {
  const config = loadConfig(fromRoot('config.example.json'), { env: {} });
  const secrets = collectSecretValues(config);
  assert.ok(secrets.includes('REPLACE_WITH_REAL_SECRET'));
  // The same value appears three times (proxyPool x2 + profile) but is returned once.
  assert.equal(secrets.filter((value) => value === 'REPLACE_WITH_REAL_SECRET').length, 1);
  assert.ok(!secrets.includes('fb-secondary'), 'usernames must not be treated as secrets');
});

test('the example config is valid JSON and its file is readable', () => {
  const raw = readJsonFile(fromRoot('config.example.json'));
  assert.equal(typeof raw, 'object');
  assert.equal(raw.profiles.length, 2);
});

test('validateConfig does not accept a non-object root', () => {
  for (const bad of [[], 'text', 42, null]) {
    const err = captureError(() => validateConfig(bad));
    assert.ok(err instanceof ConfigError);
    assert.match(err.message, /must be a JSON object/);
  }
});

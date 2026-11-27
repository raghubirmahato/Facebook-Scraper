/**
 * Unit tests for src/logger.js: JSONL shape, redaction, size rotation, level filtering and the
 * guarantee that a logging failure never throws into business logic.
 *
 * Logs go to a temporary directory under logs/ (gitignored). No network, no browser.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createLogger } from '../../src/logger.js';
import { ensureDir, formatDay, projectRoot } from '../../src/util/paths.js';

const ROOT = projectRoot();
const BASE = path.join(ROOT, 'logs', `tests-logger-${process.pid}`);

function newDir(name) {
  const dir = path.join(BASE, name);
  ensureDir(dir);
  return dir;
}

function readLines(file) {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '');
}

/** Collect everything a block writes to stderr, then restore the original writer. */
function captureStderr(fn) {
  const original = process.stderr.write;
  const captured = [];
  process.stderr.write = (chunk) => {
    captured.push(String(chunk));
    return true;
  };
  try {
    fn();
  } finally {
    process.stderr.write = original;
  }
  return captured.join('');
}

test('writes one JSON object per line with the documented fields', () => {
  const dir = newDir('shape');
  const log = createLogger({ name: 'cli', dir, level: 'debug', console: false });
  log.info('started', { target: 'page-nasa', attempt: 2 });

  const file = log.getFile();
  assert.ok(file, 'getFile() returns the active log path after the first write');
  assert.equal(path.basename(file), `cli-${formatDay(new Date())}.log`);
  assert.equal(path.dirname(file), path.resolve(dir));

  const lines = readLines(file);
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.level, 'info');
  assert.equal(entry.logger, 'cli');
  assert.equal(entry.msg, 'started');
  assert.equal(entry.target, 'page-nasa');
  assert.equal(entry.attempt, 2);
  assert.ok(!Number.isNaN(Date.parse(entry.time)), 'time is an ISO timestamp');
  assert.match(entry.time, /^\d{4}-\d{2}-\d{2}T/);
});

test('appends across writes and keeps valid JSONL', () => {
  const dir = newDir('append');
  const log = createLogger({ name: 'app', dir, console: false });
  log.info('one');
  log.warn('two', { code: 'W1' });
  log.error('three');

  const lines = readLines(log.getFile());
  assert.equal(lines.length, 3);
  const parsed = lines.map((line) => JSON.parse(line));
  assert.deepEqual(
    parsed.map((entry) => entry.level),
    ['info', 'warn', 'error'],
  );
  assert.equal(parsed[1].code, 'W1');
});

test('redacts secret fields and scrubs registered secret values from messages', () => {
  const dir = newDir('redact');
  const secret = 'correct-horse-battery';
  const log = createLogger({ name: 'redact', dir, console: false, secrets: [secret] });

  log.info(`proxy password is ${secret}`, {
    proxy: { server: 'http://proxy:8080', username: 'user', password: secret },
    cookies: [{ name: 'c_user', value: '100001' }],
  });
  log.error('auth failed with token=abcdef123456');

  const text = fs.readFileSync(log.getFile(), 'utf8');
  assert.ok(!text.includes(secret), 'the registered secret must never reach the log file');
  assert.ok(!text.includes('abcdef123456'), 'credential-looking substrings are scrubbed');

  const entry = JSON.parse(readLines(log.getFile())[0]);
  assert.equal(entry.proxy.password, '[REDACTED]');
  assert.equal(entry.proxy.username, 'user');
  assert.equal(entry.cookies, '[REDACTED]');
  assert.match(entry.msg, /\[REDACTED\]$/);
});

test('serializes Errors, cycles and BigInts without throwing', () => {
  const dir = newDir('shapes');
  const log = createLogger({ name: 'shapes', dir, console: false });
  const cyclic = { a: 1 };
  cyclic.self = cyclic;

  assert.doesNotThrow(() => {
    log.error('failed', { error: new Error('boom'), cyclic, big: 12n });
  });

  const entry = JSON.parse(readLines(log.getFile())[0]);
  assert.equal(entry.error.name, 'Error');
  assert.equal(entry.error.message, 'boom');
  assert.ok(typeof entry.error.stack === 'string');
  assert.equal(entry.cyclic.self, '[Circular]');
  assert.equal(entry.big, '12');
});

test('filters by level and honours "silent"', () => {
  const dir = newDir('levels');
  const warnOnly = createLogger({ name: 'warn-only', dir, level: 'warn', console: false });
  warnOnly.debug('debug dropped');
  warnOnly.info('info dropped');
  warnOnly.warn('warn kept');
  const keep = readLines(warnOnly.getFile());
  assert.equal(keep.length, 1);
  assert.equal(JSON.parse(keep[0]).msg, 'warn kept');

  assert.equal(warnOnly.isEnabled('error'), true);
  assert.equal(warnOnly.isEnabled('info'), false);

  const silent = createLogger({ name: 'silent', dir, level: 'silent', console: false });
  silent.error('nothing');
  assert.equal(silent.getFile(), null, 'silent never opens a file');
});

test('rotates by size, creating a .1 file and never losing lines', () => {
  const dir = newDir('rotate');
  const log = createLogger({ name: 'rotate', dir, maxBytes: 1024, maxFiles: 5, console: false });
  const payload = 'x'.repeat(150);
  for (let index = 0; index < 12; index += 1) log.info(`line-${index} ${payload}`);

  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.log'));
  const rotated = files.filter((name) => /\.\d+\.log$/.test(name));
  assert.ok(rotated.length >= 1, `expected a rotated .1 file, saw: ${files.join(', ')}`);
  assert.ok(files.includes(`rotate-${formatDay(new Date())}.1.log`));

  // Every line survives rotation exactly once.
  const all = files.flatMap((name) => readLines(path.join(dir, name)));
  assert.equal(all.length, 12);
  const indexes = all
    .map((line) => Number(/line-(\d+)/.exec(JSON.parse(line).msg)[1]))
    .sort((a, b) => a - b);
  assert.deepEqual(indexes, [...Array(12).keys()]);
});

test('rotation keeps at most maxFiles rotated files', () => {
  const dir = newDir('rotate-cap');
  const log = createLogger({ name: 'cap', dir, maxBytes: 1024, maxFiles: 2, console: false });
  for (let index = 0; index < 40; index += 1) log.info(`line-${index} ${'y'.repeat(200)}`);

  const rotated = fs.readdirSync(dir).filter((name) => /\.\d+\.log$/.test(name));
  assert.ok(rotated.length <= 2, `maxFiles=2 must cap rotated files, saw ${rotated.join(', ')}`);
  assert.ok(!fs.existsSync(path.join(dir, `cap-${formatDay(new Date())}.3.log`)));
});

test('child loggers share the file and merge bindings', () => {
  const dir = newDir('child');
  const log = createLogger({ name: 'child', dir, console: false, bindings: { run: 'r1' } });
  const scoped = log.child({ profile: 'primary' });
  log.info('parent');
  scoped.info('child');

  const lines = readLines(log.getFile()).map((line) => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].run, 'r1');
  assert.equal(lines[0].profile, undefined);
  assert.equal(lines[1].run, 'r1');
  assert.equal(lines[1].profile, 'primary');
  assert.equal(scoped.getFile(), log.getFile());
});

test('reserved field names in extra fields cannot overwrite the envelope', () => {
  const dir = newDir('reserved');
  const log = createLogger({ name: 'reserved', dir, console: false });
  log.info('hello', { level: 'fake', msg: 'fake', time: 'fake' });

  const entry = JSON.parse(readLines(log.getFile())[0]);
  assert.equal(entry.level, 'info');
  assert.equal(entry.msg, 'hello');
  assert.match(entry.time, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(entry.field_level, 'fake');
  assert.equal(entry.field_msg, 'fake');
});

test('mirrors to stderr unless JSON mode is on', () => {
  const dir = newDir('mirror');
  const plain = createLogger({ name: 'mirror', dir, level: 'info' });
  const mirrored = captureStderr(() => plain.info('visible on stderr', { step: 1 }));
  assert.match(mirrored, /visible on stderr/);
  assert.match(mirrored, /INFO/);
  assert.match(mirrored, /"step":1/);

  const jsonLog = createLogger({ name: 'mirror-json', dir, level: 'info', json: true });
  const silenced = captureStderr(() => jsonLog.info('json mode keeps stderr out'));
  assert.equal(silenced, '');
  // ... but the file record still exists.
  assert.equal(readLines(jsonLog.getFile()).length, 1);

  const quiet = createLogger({ name: 'quiet', dir, level: 'info', console: false });
  assert.equal(captureStderr(() => quiet.info('no mirror')), '');
});

test('never throws when the log directory cannot be written', () => {
  const blocked = path.join(BASE, 'blocked');
  ensureDir(BASE);
  fs.writeFileSync(blocked, 'this is a file, not a directory', 'utf8');

  const failures = [];
  const log = createLogger({ name: 'blocked', dir: blocked, console: false, onError: (err) => failures.push(err) });
  const stderr = captureStderr(() => {
    assert.doesNotThrow(() => log.info('cannot be written'));
    assert.doesNotThrow(() => log.error('still cannot be written'));
  });

  assert.equal(failures.length >= 1, true, 'onError received the I/O failure');
  assert.match(stderr, /cannot write to/);
  assert.equal(log.getFile(), null);
});

test('close() stops writing and is idempotent', () => {
  const dir = newDir('close');
  const log = createLogger({ name: 'close', dir, console: false });
  log.info('before');
  log.close();
  log.close();
  log.info('after');
  assert.equal(readLines(log.getFile()).length, 1);
  assert.equal(log.flush(), true);
});

test('sanitizes the logger name into a safe filename', () => {
  const dir = newDir('names');
  const log = createLogger({ name: 'stealth:check/../../evil', dir, console: false });
  log.info('x');
  const file = log.getFile();
  assert.equal(path.dirname(file), path.resolve(dir));
  assert.equal(path.basename(file), `stealth-check-evil-${formatDay(new Date())}.log`);
});

test('rolls the filename over at local midnight', () => {
  const dir = newDir('midnight');
  let now = new Date(2026, 0, 2, 23, 59, 0);
  const log = createLogger({ name: 'midnight', dir, console: false, now: () => now });
  log.info('late');
  assert.equal(path.basename(log.getFile()), 'midnight-2026-01-02.log');

  now = new Date(2026, 0, 3, 0, 0, 5);
  log.info('early');
  assert.equal(path.basename(log.getFile()), 'midnight-2026-01-03.log');

  const day1 = path.join(dir, 'midnight-2026-01-02.log');
  const day2 = path.join(dir, 'midnight-2026-01-03.log');
  assert.equal(readLines(day1).length, 1);
  assert.equal(readLines(day2).length, 1);
});

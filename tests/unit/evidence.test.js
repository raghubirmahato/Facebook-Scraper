/**
 * Unit tests for src/daemon/evidence.js.
 *
 * Pages are stubs: the point is the capture contract (both artefacts, ISO-profile-kind naming, crash
 * tolerance, path safety, pruning), not Playwright. No browser, no network.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  EvidenceError,
  captureEvidence,
  evidencePaths,
  evidenceStamp,
  listEvidence,
  pruneEvidence,
  sanitizePart,
} from '../../src/daemon/evidence.js';
import { ensureDir, projectRoot } from '../../src/util/paths.js';

const ROOT = projectRoot();
const TMP = path.join(ROOT, 'out', 'tests', `evidence-${process.pid}`);

/** A 1x1 transparent PNG. */
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

const FIXED = new Date('2026-01-02T03:04:05.678Z');

let counter = 0;

function caseDir() {
  counter += 1;
  return ensureDir(path.join(TMP, `case-${counter}`));
}

/**
 * Stub page. `fail` selects which call throws:
 *   'screenshot' | 'screenshot-fullpage' | 'content' | 'both'
 */
function stubPage({ html = '<html><body><h1>Checkpoint</h1></body></html>', fail = null, closed = false } = {}) {
  return {
    isClosed: () => closed || fail === 'closed',
    url: () => 'https://www.facebook.com/checkpoint/1/',
    title: async () => 'Facebook',
    content: async () => {
      if (fail === 'content' || fail === 'both') throw new Error('page.content: Target closed');
      return html;
    },
    screenshot: async (options = {}) => {
      if (fail === 'screenshot' || fail === 'both') throw new Error('page.screenshot: Target closed');
      if (fail === 'screenshot-fullpage' && options.fullPage === true) throw new Error('Page.screenshot: Timeout 10000ms exceeded');
      if (typeof options.path !== 'string') throw new Error('stub expects a path');
      fs.writeFileSync(options.path, PNG_BYTES);
    },
  };
}

test('evidenceStamp / sanitizePart / evidencePaths: Windows-safe names', () => {
  assert.equal(evidenceStamp(FIXED), '2026-01-02T03-04-05-678Z');
  assert.throws(() => evidenceStamp(new Date('nope')), (error) => error instanceof EvidenceError);

  assert.equal(sanitizePart('primary'), 'primary');
  assert.equal(sanitizePart('a/b\\c'), 'a-b-c');
  assert.equal(sanitizePart('../../etc/passwd'), 'etc-passwd');
  assert.equal(sanitizePart('..'), 'unknown');
  assert.equal(sanitizePart('   '), 'unknown');
  assert.equal(sanitizePart('x'.repeat(200)).length <= 48, true);

  const built = evidencePaths({ at: FIXED, profile: 'primary', kind: 'checkpoint', dir: TMP });
  assert.equal(built.stamp, '2026-01-02T03-04-05-678Z');
  assert.equal(built.fileBase, '2026-01-02T03-04-05-678Z-primary-checkpoint');
  assert.equal(built.base, path.join(path.resolve(TMP), built.fileBase));
});

test('captureEvidence: writes both artefacts with the ISO-profile-kind name', async () => {
  const dir = caseDir();
  const result = await captureEvidence(stubPage(), { dir, profile: 'primary', kind: 'checkpoint', now: FIXED });

  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.equal(result.capturedAt, FIXED.toISOString());
  assert.equal(result.stamp, '2026-01-02T03-04-05-678Z');
  assert.equal(result.screenshotPath, path.join(dir, '2026-01-02T03-04-05-678Z-primary-checkpoint.png'));
  assert.equal(result.htmlPath, path.join(dir, '2026-01-02T03-04-05-678Z-primary-checkpoint.html'));
  assert.equal(fs.existsSync(result.screenshotPath), true);
  assert.equal(fs.existsSync(result.htmlPath), true);
  assert.equal(fs.readFileSync(result.htmlPath, 'utf8'), '<html><body><h1>Checkpoint</h1></body></html>');
  assert.deepEqual(fs.readFileSync(result.screenshotPath), PNG_BYTES);
  assert.equal(result.bytes.png, PNG_BYTES.length);
  assert.ok(result.bytes.html > 0);
  assert.equal(result.truncatedHtml, false);
  assert.equal(result.directory, dir);
});

test('captureEvidence: now may be a function', async () => {
  const dir = caseDir();
  const result = await captureEvidence(stubPage(), { dir, profile: 'p', kind: 'captcha', now: () => FIXED });
  assert.equal(result.stamp, '2026-01-02T03-04-05-678Z');
});

test('captureEvidence: a crashing screenshot still saves the HTML and reports the error', async () => {
  const dir = caseDir();
  const result = await captureEvidence(stubPage({ fail: 'screenshot' }), { dir, profile: 'primary', kind: 'captcha', now: FIXED });
  assert.equal(result.ok, true);
  assert.equal(result.screenshotPath, null);
  assert.equal(result.bytes.png, 0);
  assert.equal(fs.existsSync(result.htmlPath), true);
  assert.ok(result.errors.some((entry) => entry.step === 'screenshot' && /Target closed/.test(entry.message)));
});

test('captureEvidence: a crashing content() still saves the screenshot', async () => {
  const dir = caseDir();
  const result = await captureEvidence(stubPage({ fail: 'content' }), { dir, profile: 'primary', kind: 'checkpoint', now: FIXED });
  assert.equal(result.ok, true);
  assert.equal(result.htmlPath, null);
  assert.equal(fs.existsSync(result.screenshotPath), true);
  assert.ok(result.errors.some((entry) => entry.step === 'html'));
});

test('captureEvidence: a full-page capture that times out falls back to the viewport', async () => {
  const dir = caseDir();
  const result = await captureEvidence(stubPage({ fail: 'screenshot-fullpage' }), {
    dir,
    profile: 'p',
    kind: 'challenge',
    fullPage: true,
    now: FIXED,
  });
  assert.equal(result.ok, true);
  assert.equal(fs.existsSync(result.screenshotPath), true);
  assert.ok(result.errors.some((entry) => /viewport screenshot instead/.test(entry.message)));
});

test('captureEvidence: a fully dead page yields ok:false and never throws', async () => {
  const dir = caseDir();
  const result = await captureEvidence(stubPage({ fail: 'both' }), { dir, profile: 'p', kind: 'challenge', now: FIXED });
  assert.equal(result.ok, false);
  assert.equal(result.screenshotPath, null);
  assert.equal(result.htmlPath, null);
  assert.deepEqual(
    result.errors.map((entry) => entry.step).sort(),
    ['html', 'screenshot'],
  );

  const nullPage = await captureEvidence(null, { dir, profile: 'p', kind: 'challenge', now: FIXED });
  assert.equal(nullPage.ok, false);
  assert.equal(nullPage.errors[0].step, 'page');

  const closed = await captureEvidence(stubPage({ closed: true }), { dir, profile: 'p', kind: 'challenge', now: FIXED });
  assert.equal(closed.ok, true, 'a closed page can still be screenshotted by the stub');
  assert.ok(closed.errors.some((entry) => entry.step === 'page'));
});

test('captureEvidence: screenshots/html can be disabled independently', async () => {
  const dir = caseDir();
  const onlyHtml = await captureEvidence(stubPage(), { dir, profile: 'p', kind: 'k', screenshots: false, now: FIXED });
  assert.equal(onlyHtml.screenshotPath, null);
  assert.equal(fs.existsSync(onlyHtml.htmlPath), true);

  const onlyPng = await captureEvidence(stubPage(), { dir, profile: 'p', kind: 'k2', html: false, now: FIXED });
  assert.equal(onlyPng.htmlPath, null);
  assert.equal(fs.existsSync(onlyPng.screenshotPath), true);
});

test('captureEvidence: HTML is truncated at maxHtmlBytes', async () => {
  const dir = caseDir();
  const html = 'x'.repeat(5000);
  const result = await captureEvidence(stubPage({ html }), { dir, profile: 'p', kind: 'k', maxHtmlBytes: 1000, now: FIXED });
  assert.equal(result.truncatedHtml, true);
  const written = fs.readFileSync(result.htmlPath, 'utf8');
  assert.ok(written.length > 1000, 'the truncation marker is appended');
  assert.ok(written.startsWith('x'.repeat(1000)));
  assert.match(written, /truncated by evidence capture at 1000 bytes/);
});

test('captureEvidence: hostile profile/kind names cannot escape the evidence directory', async () => {
  const dir = caseDir();
  const result = await captureEvidence(stubPage(), {
    dir,
    profile: '../../etc/passwd',
    kind: 'a/b',
    now: FIXED,
  });
  assert.equal(path.dirname(result.screenshotPath), dir);
  assert.equal(path.dirname(result.htmlPath), dir);
  assert.equal(result.screenshotPath.includes('..'), false);
  assert.match(path.basename(result.screenshotPath), /^2026-01-02T03-04-05-678Z-etc-passwd-a-b\.png$/);
});

test('captureEvidence: a missing directory is a programmer error and throws', async () => {
  await assert.rejects(
    () => captureEvidence(stubPage(), { profile: 'p' }),
    (error) => error instanceof EvidenceError && error.code === 'EVIDENCE_DIR_REQUIRED',
  );
  await assert.rejects(
    () => captureEvidence(stubPage(), { dir: '   ' }),
    (error) => error.code === 'EVIDENCE_DIR_REQUIRED',
  );
});

test('captureEvidence: the directory is created on demand and logger hooks are honoured', async () => {
  const dir = path.join(caseDir(), 'nested', 'deeper');
  const calls = [];
  const logger = { debug: (message, fields) => calls.push({ message, fields }), warn: (message) => calls.push({ message }) };
  const result = await captureEvidence(stubPage(), { dir, profile: 'p', kind: 'k', now: FIXED, logger });
  assert.equal(fs.existsSync(result.screenshotPath), true);
  assert.equal(calls[0].message, 'evidence captured');

  const brokenLogger = {
    debug: () => {
      throw new Error('logger exploded');
    },
  };
  const tolerant = await captureEvidence(stubPage(), { dir, profile: 'p', kind: 'k2', now: FIXED, logger: brokenLogger });
  assert.equal(tolerant.ok, true);
});

test('pruneEvidence: removes files older than retainDays and keeps the rest', () => {
  const dir = caseDir();
  const old = new Date('2025-01-01T00:00:00.000Z');
  const fresh = new Date('2026-01-01T00:00:00.000Z');
  for (const [name, when] of [
    ['old-1.png', old],
    ['old-2.html', old],
    ['fresh.png', fresh],
  ]) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, 'x');
    fs.utimesSync(file, when, when);
  }
  ensureDir(path.join(dir, 'subdir'));

  const dry = pruneEvidence(dir, { retainDays: 14, now: new Date('2026-01-02T00:00:00.000Z'), dryRun: true });
  assert.deepEqual(dry.removed.sort(), ['old-1.png', 'old-2.html']);
  assert.equal(fs.existsSync(path.join(dir, 'old-1.png')), true, 'dry run must not delete');

  const real = pruneEvidence(dir, { retainDays: 14, now: new Date('2026-01-02T00:00:00.000Z') });
  assert.deepEqual(real.removed.sort(), ['old-1.png', 'old-2.html']);
  assert.equal(real.kept, 1);
  assert.deepEqual(real.errors, []);
  assert.equal(fs.existsSync(path.join(dir, 'fresh.png')), true);
  assert.equal(fs.existsSync(path.join(dir, 'old-1.png')), false);
  assert.equal(fs.existsSync(path.join(dir, 'subdir')), true, 'directories are never touched');

  const disabled = pruneEvidence(dir, { retainDays: 0, now: new Date('2026-01-02T00:00:00.000Z') });
  assert.equal(disabled.skipped, true);
  const missing = pruneEvidence(path.join(dir, 'does-not-exist'), { retainDays: 14 });
  assert.equal(missing.skipped, true);
});

test('pruneEvidence: an empty directory is not an error', () => {
  const dir = caseDir();
  const result = pruneEvidence(dir, { retainDays: 7, now: new Date('2026-01-02T00:00:00.000Z') });
  assert.deepEqual(result, { removed: [], kept: 0, skipped: false, errors: [] });
});

test('listEvidence: newest first with sizes', () => {
  const dir = caseDir();
  const a = path.join(dir, 'a.png');
  const b = path.join(dir, 'b.html');
  fs.writeFileSync(a, 'aaaa');
  fs.writeFileSync(b, 'bb');
  fs.utimesSync(a, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
  fs.utimesSync(b, new Date('2026-02-01T00:00:00Z'), new Date('2026-02-01T00:00:00Z'));

  const listed = listEvidence(dir);
  assert.deepEqual(listed.map((entry) => entry.name), ['b.html', 'a.png']);
  assert.equal(listed[0].bytes, 2);
  assert.equal(listed[1].bytes, 4);
  assert.deepEqual(listEvidence(path.join(dir, 'nope')), []);
});

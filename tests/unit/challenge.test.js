/**
 * Unit tests for src/daemon/challenge.js — the challenge/block classifier.
 *
 * Table-driven: every fixture is a realistic `{url,title,bodyText,status}` probe, and the assertion is
 * the `kind` the daemon must act on (or `null` for a benign page). The benign cases matter as much as
 * the blocked ones: a false positive benches a healthy profile, a false negative burns it.
 *
 * No browser, no network.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BLOCKING_KINDS,
  CAPTCHA_MARKERS,
  CHALLENGE_KINDS,
  classifyResponse,
  CONFIRM_MARKERS,
  detectPageChallenge,
  isChallenge,
  isHardChallenge,
  isLoginTitle,
  normalizeText,
  analyzeUrl,
} from '../../src/daemon/challenge.js';

const PROFILE_URL = 'https://www.facebook.com/zuck';

/**
 * @type {Array<{name: string, probe: object, kind: string|null, minConfidence?: number, reasonPart?: string}>}
 */
const FIXTURES = [
  {
    name: 'checkpoint URL with an empty body',
    probe: { url: 'https://www.facebook.com/checkpoint/1501092823525282/?next=https%3A%2F%2Fwww.facebook.com%2F', title: 'Facebook', bodyText: '', status: 200 },
    kind: 'checkpoint',
    minConfidence: 0.9,
    reasonPart: 'url-checkpoint',
  },
  {
    name: 'relative checkpoint URL',
    probe: { url: '/checkpoint/828281/?next=%2F', title: 'Facebook', bodyText: '', status: 200 },
    kind: 'checkpoint',
  },
  {
    name: 'checkpoint wins over a captcha body',
    probe: {
      url: 'https://www.facebook.com/checkpoint/123456/?next=%2F',
      title: 'Security Check',
      bodyText: 'Verify you are human to continue.',
      status: 200,
    },
    kind: 'checkpoint',
  },
  {
    name: 'captcha interstitial by body',
    probe: { url: PROFILE_URL, title: 'Security Check', bodyText: 'Please confirm you are human. Verify you are human to continue.', status: 200 },
    kind: 'captcha',
  },
  {
    name: 'hcaptcha marker',
    probe: { url: PROFILE_URL, title: 'Facebook', bodyText: 'This content is not available. Complete the hcaptcha to continue.', status: 200 },
    kind: 'captcha',
  },
  {
    name: 'captcha marker in the title only',
    probe: { url: PROFILE_URL, title: 'Security Check — captcha', bodyText: '', status: 200 },
    kind: 'captcha',
  },
  {
    name: 'login redirect URL',
    probe: { url: 'https://www.facebook.com/login/?next=%2Fzuck', title: 'Log in to Facebook', bodyText: 'Log in to Facebook to start sharing and connecting with your friends.', status: 200 },
    kind: 'login',
  },
  {
    name: 'logged-out home page (login title)',
    probe: { url: 'https://www.facebook.com/', title: 'Facebook – log in or sign up', bodyText: 'Create an account or log in to Facebook.', status: 200 },
    kind: 'login',
  },
  {
    name: 'temporarily blocked',
    probe: { url: PROFILE_URL, title: 'Facebook', bodyText: "You're temporarily blocked. You can't use this feature right now. Please try again later.", status: 200 },
    kind: 'temporary-block',
    minConfidence: 0.9,
  },
  {
    name: 'temporarily restricted with a login URL still reports the block',
    probe: { url: 'https://www.facebook.com/login/?next=%2F', title: 'Facebook', bodyText: 'Your account is temporarily restricted from posting.', status: 200 },
    kind: 'temporary-block',
  },
  {
    name: 'suspended account',
    probe: { url: 'https://www.facebook.com/', title: 'Facebook', bodyText: 'We suspended your account on 1 January 2026. You can appeal this decision.', status: 200 },
    kind: 'suspended',
  },
  {
    name: 'unusual activity',
    probe: { url: PROFILE_URL, title: 'Facebook', bodyText: 'We detected unusual activity on your account. Please secure your account.', status: 200 },
    kind: 'unusual-activity',
  },
  {
    name: 'security check',
    probe: { url: PROFILE_URL, title: 'Facebook', bodyText: 'Please complete a security check to continue. This helps us keep your account safe.', status: 200 },
    kind: 'security-check',
  },
  {
    name: "'Please confirm this was you'",
    probe: { url: PROFILE_URL, title: 'Facebook', bodyText: 'Please confirm this was you to continue using Facebook.', status: 200 },
    kind: 'confirm',
  },
  {
    name: "'confirm your identity'",
    probe: { url: PROFILE_URL, title: 'Facebook', bodyText: 'Confirm your identity to continue.', status: 200 },
    kind: 'confirm',
  },
  {
    name: 'weak confirm phrase with a security context',
    probe: { url: PROFILE_URL, title: 'Facebook', bodyText: 'Please confirm that you tried to sign in from this location.', status: 200 },
    kind: 'confirm',
  },
  {
    name: 'HTTP 429 with no body text',
    probe: { url: PROFILE_URL, title: 'Facebook', bodyText: '', status: 429 },
    kind: 'temporary-block',
  },
  {
    name: 'HTTP 429 is not explained away by feed chrome',
    probe: { url: PROFILE_URL, title: 'Facebook', bodyText: "What's on your mind? News feed.", status: 429 },
    kind: 'temporary-block',
  },
  {
    name: 'benign feed page containing the word confirm',
    probe: {
      url: PROFILE_URL,
      title: 'Sara Miller | Facebook',
      bodyText: "What's on your mind? News feed. Your friend Sara confirmed the event and asked you to confirm your attendance.",
      status: 200,
    },
    kind: null,
  },
  {
    name: 'benign post asking you to confirm attendance (no feed chrome)',
    probe: {
      url: 'https://www.facebook.com/events/1234',
      title: 'Community meetup',
      bodyText: 'Sara confirmed the event. Please confirm your attendance at the party.',
      status: 200,
    },
    kind: null,
  },
  {
    name: 'benign feed post that merely mentions a security check',
    probe: {
      url: PROFILE_URL,
      title: 'Facebook',
      bodyText: "What's on your mind? News feed. The security check at the airport took two hours.",
      status: 200,
    },
    kind: null,
  },
  {
    name: 'benign profile page with a friend count',
    probe: { url: PROFILE_URL, title: 'Mark Zuckerberg | Facebook', bodyText: 'Mark Zuckerberg. 120M followers. Follow. Photos. Friends.', status: 200 },
    kind: null,
  },
  {
    name: 'empty probe',
    probe: {},
    kind: null,
  },
];

test('classifyResponse: table of blocked and benign pages', () => {
  for (const fixture of FIXTURES) {
    const verdict = classifyResponse(fixture.probe);
    const label = `${fixture.name} -> ${JSON.stringify(verdict.kind)} (${verdict.reasons.join(', ')})`;
    assert.equal(verdict.blocked, fixture.kind !== null, `blocked mismatch: ${label}`);
    assert.equal(verdict.kind, fixture.kind, `kind mismatch: ${label}`);
    if (fixture.kind !== null) {
      assert.ok(CHALLENGE_KINDS.includes(verdict.kind), `${fixture.name}: kind must be a known kind`);
      assert.ok(verdict.confidence > 0 && verdict.confidence <= 1, `${fixture.name}: confidence out of range`);
      assert.ok(verdict.reasons.length > 0, `${fixture.name}: blocked verdict needs a reason`);
      assert.ok(verdict.signals && typeof verdict.signals === 'object', `${fixture.name}: signals missing`);
      if (fixture.minConfidence !== undefined) {
        assert.ok(verdict.confidence >= fixture.minConfidence, `${fixture.name}: confidence ${verdict.confidence} < ${fixture.minConfidence}`);
      }
      if (fixture.reasonPart !== undefined) {
        assert.ok(
          verdict.reasons.some((reason) => reason.includes(fixture.reasonPart)),
          `${fixture.name}: expected a reason containing ${fixture.reasonPart}, got ${JSON.stringify(verdict.reasons)}`,
        );
      }
    } else {
      assert.equal(verdict.confidence, 0, `${fixture.name}: benign verdict must carry 0 confidence`);
    }
  }
});

test('classifyResponse: benign feed page with the word confirm is explicitly not blocked', () => {
  const verdict = classifyResponse({
    url: 'https://www.facebook.com/',
    title: 'Facebook',
    bodyText: "What's on your mind? News feed. Please confirm your attendance at the Community event.",
    status: 200,
  });
  assert.equal(verdict.blocked, false);
  assert.equal(verdict.kind, null);
  // The weak phrase has no security context in its sentence, so nothing even matched.
  assert.ok(verdict.signals.feedMarkers.length >= 2);
});

test('classifyResponse: body-only security-check match is suppressed by feed chrome', () => {
  const verdict = classifyResponse({
    url: 'https://www.facebook.com/',
    title: 'Facebook',
    bodyText: "What's on your mind? The security check at the airport was slow.",
    status: 200,
  });
  assert.equal(verdict.blocked, false);
  assert.equal(verdict.kind, null);
  assert.equal(verdict.signals.suppressedKind, 'security-check');
  assert.ok(verdict.reasons.some((reason) => reason.startsWith('benign-feed-suppressed')));
});

test('classifyResponse: same security-check text without feed chrome IS a challenge', () => {
  const verdict = classifyResponse({
    url: 'https://www.facebook.com/',
    title: 'Facebook',
    bodyText: 'Security check: complete the check to continue.',
    status: 200,
  });
  assert.equal(verdict.blocked, true);
  assert.equal(verdict.kind, 'security-check');
});

test('classifyResponse: never throws on hostile input and reports the probe values', () => {
  for (const input of [undefined, null, 42, 'nope', [], { url: 42, title: {}, bodyText: [], status: '429' }, { url: 'not a url' }]) {
    const verdict = classifyResponse(input);
    assert.equal(verdict.blocked, false);
    assert.equal(verdict.kind, null);
    assert.ok(Array.isArray(verdict.reasons));
    assert.ok(verdict.signals && typeof verdict.signals === 'object');
  }
});

test('classifyResponse: records the URL path and status in signals', () => {
  const verdict = classifyResponse({
    url: 'https://www.facebook.com/checkpoint/999/?next=%2F',
    title: 'Facebook',
    bodyText: 'Verify you are human',
    status: 503,
  });
  assert.equal(verdict.kind, 'checkpoint');
  assert.equal(verdict.signals.url.path, '/checkpoint/999/');
  assert.equal(verdict.signals.url.hasCheckpoint, true);
  assert.equal(verdict.signals.status, 503);
  assert.ok(verdict.signals.markers.captcha.includes('verify you are human'));
});

test('isChallenge / isHardChallenge helpers', () => {
  assert.equal(isChallenge({ url: 'https://www.facebook.com/checkpoint/1/', title: 'x', bodyText: '' }), true);
  assert.equal(isChallenge({ url: 'https://www.facebook.com/zuck', title: 'Zuck', bodyText: 'Followers 120M' }), false);
  assert.equal(isHardChallenge('checkpoint'), true);
  assert.equal(isHardChallenge('suspended'), true);
  assert.equal(isHardChallenge('confirm'), true);
  assert.equal(isHardChallenge('login'), false);
  assert.equal(isHardChallenge(null), false);
  assert.ok(BLOCKING_KINDS.includes('captcha'));
});

test('analyzeUrl: absolute, relative and garbage URLs', () => {
  const absolute = analyzeUrl('https://www.facebook.com/checkpoint/1/?next=%2F');
  assert.equal(absolute.hasCheckpoint, true);
  assert.equal(absolute.hasLogin, false);
  assert.equal(absolute.host, 'www.facebook.com');

  const relative = analyzeUrl('/checkpoint/77/');
  assert.equal(relative.hasCheckpoint, true);
  assert.equal(relative.path, '/checkpoint/77/');

  const login = analyzeUrl('https://www.facebook.com/login/device-based/regular/login/?next=%2F');
  assert.equal(login.hasLogin, true);

  const recover = analyzeUrl('https://www.facebook.com/recover/initiate/');
  assert.equal(recover.hasRecover, true);
  assert.equal(recover.hasLogin, false);

  // Almost anything is a valid *relative* URL; the point is that parsing never throws and never
  // invents a checkpoint.
  const garbage = analyzeUrl('::::');
  assert.equal(garbage.hasCheckpoint, false);
  assert.equal(garbage.hasLogin, false);
  assert.equal(typeof garbage.path, 'string');
  assert.deepEqual(analyzeUrl(null), { raw: '', path: '', host: '', hasCheckpoint: false, hasLogin: false, hasRecover: false });
});

test('normalizeText: lowercases, straightens quotes and collapses whitespace', () => {
  assert.equal(normalizeText('  We  SUSPENDED\u00a0\u2018your\u2019 account  '), "we suspended 'your' account");
  assert.equal(normalizeText(null), '');
  assert.equal(normalizeText(123), '');
  assert.ok(normalizeText('x'.repeat(10), 5).length === 5);
});

test('isLoginTitle', () => {
  assert.equal(isLoginTitle(normalizeText('Log in to Facebook')), true);
  assert.equal(isLoginTitle(normalizeText('Facebook \u2013 log in or sign up')), true);
  assert.equal(isLoginTitle(normalizeText('Sign in to continue')), true);
  assert.equal(isLoginTitle(normalizeText('Mark Zuckerberg | Facebook')), false);
  assert.equal(isLoginTitle(normalizeText('')), false);
});

test('marker lists are frozen and lower-case', () => {
  for (const list of [CHALLENGE_KINDS, CAPTCHA_MARKERS, CONFIRM_MARKERS]) {
    assert.ok(Object.isFrozen(list), 'marker lists must be frozen');
  }
  for (const marker of [...CAPTCHA_MARKERS, ...CONFIRM_MARKERS]) {
    assert.equal(marker, marker.toLowerCase(), `marker must be lower-case: ${marker}`);
  }
});

// -------------------------------------------------------------------------------------------------
// detectPageChallenge — live page probing (stub pages, no browser)
// -------------------------------------------------------------------------------------------------

function stubPage({ url = PROFILE_URL, title = 'Facebook', body = '', closed = false, fail = null } = {}) {
  return {
    isClosed: () => closed,
    url: () => {
      if (fail === 'url') throw new Error('Target page, context or browser has been closed');
      return url;
    },
    title: async () => {
      if (fail === 'title') throw new Error('page.title: crashed');
      return title;
    },
    evaluate: async () => {
      if (fail === 'evaluate') throw new Error('Execution context was destroyed.');
      return body;
    },
    content: async () => `<html><body><p>${body}</p></body></html>`,
  };
}

test('detectPageChallenge: detects a checkpoint from a live-looking page', async () => {
  const page = stubPage({ url: 'https://www.facebook.com/checkpoint/42/?next=%2F', title: 'Facebook', body: '' });
  const verdict = await detectPageChallenge(page);
  assert.equal(verdict.blocked, true);
  assert.equal(verdict.kind, 'checkpoint');
});

test('detectPageChallenge: reads the visible body text', async () => {
  const page = stubPage({ body: "You're temporarily blocked from doing this." });
  const verdict = await detectPageChallenge(page);
  assert.equal(verdict.blocked, true);
  assert.equal(verdict.kind, 'temporary-block');
});

test('detectPageChallenge: benign page', async () => {
  const page = stubPage({ title: 'Mark Zuckerberg | Facebook', body: 'Mark Zuckerberg. 120M followers.' });
  const verdict = await detectPageChallenge(page);
  assert.equal(verdict.blocked, false);
  assert.equal(verdict.kind, null);
});

test('detectPageChallenge: closed page is benign with an explicit reason', async () => {
  const verdict = await detectPageChallenge(stubPage({ closed: true }));
  assert.equal(verdict.blocked, false);
  assert.ok(verdict.reasons.includes('page-closed'));
  assert.equal(verdict.signals.page, 'closed');
});

test('detectPageChallenge: page crashes are tolerated per call', async () => {
  const verdict = await detectPageChallenge(stubPage({ fail: 'title' }));
  assert.equal(verdict.blocked, false);
  assert.ok(verdict.reasons.some((reason) => reason.startsWith('probe-error:title')), JSON.stringify(verdict.reasons));

  const destroyed = await detectPageChallenge(stubPage({ body: "You're temporarily blocked", fail: 'evaluate' }));
  assert.equal(destroyed.blocked, false, 'body probe failed, so no evidence');
  assert.ok(destroyed.signals.probeErrors.some((entry) => entry.startsWith('body:')));
});

test('detectPageChallenge: falls back to page.content() when evaluate is unavailable', async () => {
  const page = {
    url: () => PROFILE_URL,
    title: async () => 'Facebook',
    content: async () => '<html><body><h1>We suspended your account</h1></body></html>',
  };
  const verdict = await detectPageChallenge(page);
  assert.equal(verdict.blocked, true);
  assert.equal(verdict.kind, 'suspended');
});

test('detectPageChallenge: null page and logger hooks never throw', async () => {
  const verdict = await detectPageChallenge(null);
  assert.equal(verdict.blocked, false);
  assert.ok(verdict.reasons.includes('no-page'));

  const calls = [];
  const logger = {
    debug: (message, fields) => calls.push({ message, fields }),
    warn: (message) => calls.push({ message }),
  };
  const detected = await detectPageChallenge(stubPage({ url: 'https://www.facebook.com/checkpoint/1/' }), { logger });
  assert.equal(detected.kind, 'checkpoint');
  assert.equal(calls.length, 1);

  const brokenLogger = {
    debug: () => {
      throw new Error('logger exploded');
    },
  };
  const tolerant = await detectPageChallenge(stubPage({ url: 'https://www.facebook.com/checkpoint/1/' }), { logger: brokenLogger });
  assert.equal(tolerant.blocked, true);
});

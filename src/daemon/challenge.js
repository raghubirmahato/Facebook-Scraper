/**
 * Challenge / block detection (contract C10, requirement E12).
 *
 * What this module is for
 * -----------------------
 * A logged-in scraper is eventually shown a checkpoint, a captcha or a "you're temporarily blocked"
 * interstitial. Detecting that *before* the extractor starts harvesting an error page is the
 * difference between a session that cools down gracefully and one that gets permanently disabled.
 * Everything here is therefore:
 *
 * - **Pure and total**: `classifyResponse()` takes plain values (`{url,title,bodyText,status}`) and
 *   never throws, whatever a page or a proxy hands it. A detector that throws inside a 24/7 daemon
 *   loop is worse than no detector.
 * - **Signal-based, not one-word based**: bare words like "confirm" appear on an ordinary news feed.
 *   A match therefore needs a *phrase* (optionally a security context word in the same sentence), and
 *   a body-only match is suppressed when the page also shows Facebook feed chrome.
 * - **Deterministic**: same input, same `kind`/`confidence`/`reasons`, so a blocked response can be
 *   replayed from a log line.
 *
 * Kinds (stable strings, used by the supervisor, health store and evidence naming)
 * ------------------------------------------------------------------------------
 *   checkpoint        `/checkpoint/...` URL: Facebook's identity-verification interstitial
 *   captcha           captcha / "verify you are human" / hcaptcha / recaptcha markers
 *   login             a login URL or login page title (the session lost its c_user cookie)
 *   temporary-block   "temporarily blocked / restricted / suspended"
 *   suspended         "we suspended your account" / "your account has been disabled"
 *   unusual-activity  "we detected unusual activity / traffic / login"
 *   security-check    "security check / security checkup"
 *   confirm           "confirm your identity / confirm this was you / please confirm <security ctx>"
 *
 * Priority is the order above: the URL signal wins over page text, a captcha wins over the
 * "security check" title Facebook puts on captcha pages, and a real block marker wins over HTTP 429.
 */
import { isPlainObject } from '../config.js';

/** Every kind this module can report (stable contract; do not rename). */
export const CHALLENGE_KINDS = Object.freeze([
  'checkpoint',
  'captcha',
  'login',
  'temporary-block',
  'suspended',
  'unusual-activity',
  'security-check',
  'confirm',
]);

/** Kinds that mean "the account is blocked and the run must stop touching it for a while". */
export const BLOCKING_KINDS = CHALLENGE_KINDS;

/**
 * Captcha markers. `captcha` also covers `recaptcha`/`hcaptcha`/`g-recaptcha` because those strings
 * all contain it; the extra entries catch the human-readable variants Facebook and its vendors use.
 */
export const CAPTCHA_MARKERS = Object.freeze([
  'captcha',
  'verify you are human',
  'verify that you are human',
  'verify you are a human',
  'prove you are human',
  'prove that you are human',
  'not a robot',
  'i am not a robot',
  "i'm not a robot",
  'select all images with',
  'select each image',
  'press and hold',
]);

/** "You are doing that too fast" style blocks. */
export const TEMPORARY_BLOCK_MARKERS = Object.freeze([
  'temporarily blocked',
  'temporarily restricted',
  'temporarily suspended',
  'temporarily locked',
  'temporarily disabled',
  'temporarily unable',
  "you're blocked",
  'you are blocked',
  'this account is blocked',
  'you have been blocked',
]);

/** "We noticed something unusual" — the pre-checkpoint warning. */
export const UNUSUAL_ACTIVITY_MARKERS = Object.freeze([
  'unusual activity',
  'unusual traffic',
  'unusual login',
  'unusual logins',
  'unusual attempt',
  'suspicious activity',
  'suspicious login',
  'suspicious traffic',
  'we noticed unusual',
  'we detected unusual',
  'unrecognized login',
  'unrecognised login',
  'unrecognized device',
  'new device login',
]);

/** Account-level enforcement. */
export const SUSPENDED_MARKERS = Object.freeze([
  'we suspended your account',
  'your account has been suspended',
  'your account was suspended',
  'account suspended',
  'account has been suspended',
  'we disabled your account',
  'your account has been disabled',
  'your account was disabled',
  'account has been disabled',
  'we restricted your account',
  'your account has been restricted',
  'we removed your account',
]);

/** Facebook's "security check" interstitial wording. */
export const SECURITY_CHECK_MARKERS = Object.freeze([
  'security check',
  'security checkup',
  'security checkpoint',
  'complete a security check',
  'security verification',
  'verify your identity',
  'identity verification',
]);

/**
 * Identity-confirmation phrases. These are deliberately multi-word: a news feed post that says
 * "confirm your attendance" or a friend "confirmed the event" must never look like a challenge.
 */
export const CONFIRM_MARKERS = Object.freeze([
  'confirm your identity',
  'confirm your account',
  'confirm this was you',
  'confirm it was you',
  "confirm it's you",
  "confirm that it's you",
  'confirm your login',
  'confirm your recent login',
  'confirm your password',
  'confirm you are the account owner',
  'confirm your identity to continue',
  'we need to confirm',
  'confirm your information to continue',
]);

/**
 * Weak phrases: only a challenge when the *same sentence* also carries a security-context word
 * (`WEAK_CONFIRM_CONTEXT`), which is what separates "Please confirm this was you" from
 * "Please confirm your attendance at the event".
 */
export const WEAK_CONFIRM_MARKERS = Object.freeze([
  'please confirm',
  'you need to confirm',
  'you must confirm',
  'confirm that you',
  'confirm that this',
]);

/** Security context that upgrades a weak phrase above into a challenge. */
export const WEAK_CONFIRM_CONTEXT =
  /\b(?:identit(?:y|ies)|account|log\s?in|sign\s?in|security|verif(?:y|ication)|unusual|suspicious|device|activity|session|password|checkpoint|facebook)\b/i;

/**
 * Feed chrome that means "this is a normal logged-in page, not an interstitial". Two markers (one
 * for the weak `confirm`/`security-check` kinds) suppress a body-only match.
 */
export const FEED_MARKERS = Object.freeze([
  "what's on your mind",
  'whats on your mind',
  'news feed',
  'create post',
  'suggested for you',
  'your story',
  'like · comment · share',
  'like comment share',
  'see more of',
  'see all',
  'join group',
  'people you may know',
  'watch video',
]);

/** How much of a page body is scanned. Facebook pages are large; 400 KB of text is plenty. */
export const MAX_SCAN_CHARS = 400_000;

/** Kinds that a feed-chrome guard may suppress (URL-derived kinds never are). */
const SUPPRESSIBLE_KINDS = Object.freeze(['captcha', 'temporary-block', 'suspended', 'unusual-activity', 'security-check', 'confirm']);

/** Feed markers needed to suppress, by kind. Phrase-only kinds are easy to accuse falsely. */
const SUPPRESS_THRESHOLD = Object.freeze({ 'security-check': 1, confirm: 1 });

/**
 * Kind priority when several signals match at once. A block marker outranks a login URL: a blocked
 * account is frequently redirected *to* `/login`, and then "temporarily blocked" is the useful fact.
 */
const KIND_PRIORITY = Object.freeze([
  'checkpoint',
  'captcha',
  'temporary-block',
  'suspended',
  'unusual-activity',
  'security-check',
  'confirm',
  'login',
]);

// -------------------------------------------------------------------------------------------------
// normalisation helpers
// -------------------------------------------------------------------------------------------------

/**
 * Lowercase, collapse whitespace, straighten smart apostrophes and truncate. Everything else in this
 * module searches the normalised text, so `“We suspended…”` and `"we suspended..."` behave the same.
 *
 * @param {unknown} value
 * @param {number} [limit]
 * @returns {string}
 */
export function normalizeText(value, limit = MAX_SCAN_CHARS) {
  if (typeof value !== 'string' || value === '') return '';
  let text = value;
  if (text.length > limit) text = text.slice(0, limit);
  return text
    .replace(/[\u2018\u2019\u02bc\u2032]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Split normalised text into sentences (also splits on newlines that survived whitespace folding). */
function splitSentences(text) {
  if (text === '') return [];
  return text.split(/[.!?;]+|\n+/).map((part) => part.trim()).filter(Boolean);
}

/** First marker contained in `text`, or null. */
function firstMarker(text, markers) {
  if (text === '') return null;
  for (const marker of markers) {
    if (text.includes(marker)) return marker;
  }
  return null;
}

/** Every marker contained in `text` (capped: a page repeating "captcha" 400x is not interesting). */
function allMarkers(text, markers, limit = 3) {
  if (text === '') return [];
  const found = [];
  for (const marker of markers) {
    if (text.includes(marker)) {
      found.push(marker);
      if (found.length >= limit) break;
    }
  }
  return found;
}

/**
 * Analyse a URL without ever throwing. Relative URLs are resolved against the real base so
 * `/checkpoint/?next=...` is detected exactly like the absolute form.
 *
 * @param {unknown} raw
 * @returns {{ raw: string, path: string, host: string, hasCheckpoint: boolean, hasLogin: boolean, hasRecover: boolean }}
 */
export function analyzeUrl(raw) {
  const empty = { raw: '', path: '', host: '', hasCheckpoint: false, hasLogin: false, hasRecover: false };
  if (typeof raw !== 'string' || raw.trim() === '') return empty;
  let parsed;
  try {
    parsed = new URL(raw.trim(), 'https://www.facebook.com');
  } catch {
    return { ...empty, raw: raw.trim().slice(0, 2048) };
  }
  const path = parsed.pathname || '';
  return {
    raw: raw.trim().slice(0, 2048),
    path,
    host: parsed.hostname,
    hasCheckpoint: /(?:^|\/)checkpoint(?:\/|$)/i.test(path),
    hasLogin: /(?:^|\/)(?:login(?:\.php)?|signin|sign-in)(?:\/|$)/i.test(path),
    hasRecover: /(?:^|\/)(?:recover|recovery)(?:\/|$)/i.test(path),
  };
}

/** True when the title is a login page title such as "Log in to Facebook" / "Facebook – log in or sign up". */
export function isLoginTitle(titleText) {
  if (titleText === '') return false;
  return /\b(?:log\s?in|sign\s?in|log\s?into)\b/.test(titleText);
}

/** Feed chrome signals present in the body (used by the false-positive guard). */
function findFeedMarkers(bodyText) {
  const found = [];
  for (const marker of FEED_MARKERS) {
    if (bodyText.includes(marker)) {
      found.push(marker);
      if (found.length >= 4) break;
    }
  }
  return found;
}

/** Does any sentence contain both a weak confirm phrase and a security-context word? */
function weakConfirmMatch(bodyText) {
  const sentences = splitSentences(bodyText);
  for (const sentence of sentences) {
    const phrase = firstMarker(sentence, WEAK_CONFIRM_MARKERS);
    if (phrase !== null && WEAK_CONFIRM_CONTEXT.test(sentence)) return { phrase, sentence: sentence.slice(0, 160) };
  }
  return null;
}

// -------------------------------------------------------------------------------------------------
// classification rules
// -------------------------------------------------------------------------------------------------

/**
 * @typedef {{ kind: string, confidence: number, reason: string, source: 'url'|'title'|'body'|'status' }} ChallengeMatch
 */

/**
 * Run every rule and return the matches, in priority order. Rules are cheap substring checks, so
 * running them all is fine and gives confidence boosting plus a complete evidence trail.
 *
 * @param {object} probe normalised probe values
 * @returns {ChallengeMatch[]}
 */
function matchRules(probe) {
  const matches = [];
  const { url, titleText, bodyText, status } = probe;

  // 1. checkpoint URL — the strongest possible signal, never suppressed.
  if (url.hasCheckpoint) {
    matches.push({ kind: 'checkpoint', confidence: 0.97, reason: `url-checkpoint:${url.path}`, source: 'url' });
  }

  // 2. captcha markers in the title or body.
  const captchaMarker = firstMarker(`${titleText} ${bodyText}`.trim(), CAPTCHA_MARKERS);
  if (captchaMarker !== null) {
    matches.push({ kind: 'captcha', confidence: 0.95, reason: `captcha-marker:${captchaMarker}`, source: bodyText.includes(captchaMarker) ? 'body' : 'title' });
  }

  // 3. login — URL first (the cookie is gone), title second.
  if (url.hasLogin) {
    matches.push({ kind: 'login', confidence: 0.9, reason: `url-login:${url.path}`, source: 'url' });
  } else if (url.hasRecover) {
    matches.push({ kind: 'login', confidence: 0.72, reason: `url-recover:${url.path}`, source: 'url' });
  } else if (isLoginTitle(titleText)) {
    matches.push({ kind: 'login', confidence: 0.8, reason: `title-login:${titleText.slice(0, 80)}`, source: 'title' });
  }

  // 4. body markers, most specific wins by rule order.
  const blockedMarker = firstMarker(bodyText, TEMPORARY_BLOCK_MARKERS);
  if (blockedMarker !== null) {
    matches.push({ kind: 'temporary-block', confidence: 0.92, reason: `temporary-block:${blockedMarker}`, source: 'body' });
  }
  const suspendedMarker = firstMarker(bodyText, SUSPENDED_MARKERS);
  if (suspendedMarker !== null) {
    matches.push({ kind: 'suspended', confidence: 0.9, reason: `suspended:${suspendedMarker}`, source: 'body' });
  }
  const unusualMarker = firstMarker(bodyText, UNUSUAL_ACTIVITY_MARKERS);
  if (unusualMarker !== null) {
    matches.push({ kind: 'unusual-activity', confidence: 0.88, reason: `unusual-activity:${unusualMarker}`, source: 'body' });
  }
  const securityMarker = firstMarker(bodyText, SECURITY_CHECK_MARKERS);
  if (securityMarker !== null) {
    matches.push({ kind: 'security-check', confidence: 0.78, reason: `security-check:${securityMarker}`, source: 'body' });
  }
  const confirmMarker = firstMarker(bodyText, CONFIRM_MARKERS);
  if (confirmMarker !== null) {
    matches.push({ kind: 'confirm', confidence: 0.85, reason: `confirm:${confirmMarker}`, source: 'body' });
  } else {
    const weak = weakConfirmMatch(bodyText);
    if (weak) {
      matches.push({ kind: 'confirm', confidence: 0.7, reason: `confirm-weak:${weak.phrase}`, source: 'body' });
    }
  }

  // 5. HTTP status last: a real interstitial marker is better evidence than "429".
  if (Number.isFinite(status) && (status === 429 || status === 403 || status === 999)) {
    matches.push({ kind: 'temporary-block', confidence: 0.55, reason: `http-${status}`, source: 'status' });
  }

  // Stable priority order, then the strongest confidence within a kind.
  matches.sort((a, b) => {
    const pa = KIND_PRIORITY.indexOf(a.kind);
    const pb = KIND_PRIORITY.indexOf(b.kind);
    if (pa !== pb) return pa - pb;
    if (a.source !== b.source) {
      const order = { url: 0, title: 1, status: 2, body: 3 };
      return (order[a.source] ?? 9) - (order[b.source] ?? 9);
    }
    return b.confidence - a.confidence;
  });
  return matches;
}

/**
 * @typedef {object} ChallengeVerdict
 * @property {boolean} blocked
 * @property {string|null} kind one of {@link CHALLENGE_KINDS} when blocked
 * @property {number} confidence 0..1
 * @property {string[]} reasons human-readable evidence trail (no secrets, safe to log)
 * @property {object} signals structured probe values, safe to log and to persist
 */

function emptySignals() {
  return {
    url: { raw: '', path: '', host: '', hasCheckpoint: false, hasLogin: false },
    title: '',
    markers: {},
    feedMarkers: [],
    status: null,
    suppressedKind: null,
  };
}

/**
 * Classify a page/response as blocked or benign.
 *
 * @param {object} [input]
 * @param {string} [input.url] final page URL (absolute or relative)
 * @param {string} [input.title] document.title
 * @param {string} [input.bodyText] visible text (or raw HTML — markers are substring checks)
 * @param {number|null} [input.status] HTTP status of the document response, when known
 * @returns {ChallengeVerdict}
 */
export function classifyResponse(input) {
  const probeInput = isPlainObject(input) ? input : {};
  const url = analyzeUrl(probeInput.url);
  const titleText = normalizeText(probeInput.title, 4096);
  const bodyText = normalizeText(probeInput.bodyText);
  const status = Number.isFinite(probeInput.status) ? probeInput.status : null;

  const signals = emptySignals();
  signals.url = {
    raw: url.raw,
    path: url.path,
    host: url.host,
    hasCheckpoint: url.hasCheckpoint,
    hasLogin: url.hasLogin,
  };
  signals.title = titleText.slice(0, 200);
  signals.status = status;
  signals.feedMarkers = findFeedMarkers(bodyText);
  signals.markers = {
    captcha: allMarkers(bodyText, CAPTCHA_MARKERS),
    temporaryBlock: allMarkers(bodyText, TEMPORARY_BLOCK_MARKERS),
    suspended: allMarkers(bodyText, SUSPENDED_MARKERS),
    unusualActivity: allMarkers(bodyText, UNUSUAL_ACTIVITY_MARKERS),
    securityCheck: allMarkers(bodyText, SECURITY_CHECK_MARKERS),
    confirm: allMarkers(bodyText, CONFIRM_MARKERS),
    weakConfirm: firstMarker(bodyText, WEAK_CONFIRM_MARKERS),
    loginTitle: isLoginTitle(titleText),
  };

  const matches = matchRules({ url, titleText, bodyText, status });
  if (matches.length === 0) {
    return { blocked: false, kind: null, confidence: 0, reasons: ['no-challenge-signal'], signals };
  }

  const primary = matches[0];
  const feedCount = signals.feedMarkers.length;
  const urlSignal = primary.source === 'url';

  // False-positive guard: only a BODY-derived match can be explained away by feed chrome. A URL
  // (`/checkpoint`) or an HTTP status (429) is evidence regardless of what the page renders.
  if (!urlSignal && primary.source === 'body' && SUPPRESSIBLE_KINDS.includes(primary.kind)) {
    const threshold = SUPPRESS_THRESHOLD[primary.kind] ?? 2;
    if (feedCount >= threshold) {
      signals.suppressedKind = primary.kind;
      return {
        blocked: false,
        kind: null,
        confidence: 0,
        reasons: [`benign-feed-suppressed:${primary.kind}`, `feed-markers:${signals.feedMarkers.join('|')}`],
        signals,
      };
    }
  }

  // Additional independent signals raise confidence slightly (capped below certainty: a screenshot is
  // still worth capturing, and no heuristic deserves 1.0).
  const corroborating = matches.filter((match) => match.kind !== primary.kind || match.source !== primary.source);
  const confidence = Math.min(0.99, Number((primary.confidence + corroborating.length * 0.02).toFixed(3)));

  const reasons = matches.slice(0, 6).map((match) => match.reason);
  return { blocked: true, kind: primary.kind, confidence, reasons, signals };
}

/**
 * Convenience predicate for callers that only care whether the response is a challenge.
 * @param {object} input see {@link classifyResponse}
 * @returns {boolean}
 */
export function isChallenge(input) {
  return classifyResponse(input).blocked;
}

/**
 * Classify one kind as a "hard" block that requires a profile/proxy rotation (as opposed to a soft
 * one where a cooldown is enough). `checkpoint` and `suspended` are the hard ones: the account itself
 * is being challenged.
 *
 * @param {string|null|undefined} kind
 * @returns {boolean}
 */
export function isHardChallenge(kind) {
  return kind === 'checkpoint' || kind === 'suspended' || kind === 'confirm';
}

// -------------------------------------------------------------------------------------------------
// live page probing
// -------------------------------------------------------------------------------------------------

/** Crude HTML -> text for the `page.content()` fallback (scripts/styles removed). */
function htmlToText(html) {
  if (typeof html !== 'string' || html === '') return '';
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
}

function messageOf(error) {
  try {
    return error instanceof Error ? error.message : String(error);
  } catch {
    return 'unknown error';
  }
}

/**
 * Probe a live Playwright page for a challenge.
 *
 * Every page call is individually guarded: a crashed renderer, a detached frame or a page that closed
 * mid-probe yields a benign verdict with an extra reason instead of an exception. The caller (daemon
 * supervisor) must be able to treat this as "just another check".
 *
 * @param {object|null|undefined} page Playwright Page (or any object exposing url/title/evaluate/content)
 * @param {{ status?: number|null, logger?: object }} [options]
 * @returns {Promise<ChallengeVerdict>}
 */
export async function detectPageChallenge(page, options = {}) {
  const settings = isPlainObject(options) ? options : {};
  if (!page || (typeof page !== 'object' && typeof page !== 'function')) {
    const verdict = classifyResponse({ status: settings.status ?? null });
    verdict.reasons = [...verdict.reasons, 'no-page'];
    verdict.signals.page = 'missing';
    return verdict;
  }

  const probe = { url: '', title: '', bodyText: '', status: Number.isFinite(settings.status) ? settings.status : null };
  const probeErrors = [];

  try {
    if (typeof page.isClosed === 'function' && page.isClosed()) {
      const verdict = classifyResponse(probe);
      verdict.reasons = [...verdict.reasons, 'page-closed'];
      verdict.signals.page = 'closed';
      return verdict;
    }
  } catch (error) {
    probeErrors.push(`isClosed:${messageOf(error)}`);
  }

  try {
    if (typeof page.url === 'function') probe.url = String(page.url() ?? '');
  } catch (error) {
    probeErrors.push(`url:${messageOf(error)}`);
  }

  try {
    if (typeof page.title === 'function') probe.title = String((await page.title()) ?? '');
  } catch (error) {
    probeErrors.push(`title:${messageOf(error)}`);
  }

  try {
    if (typeof page.evaluate === 'function') {
      const text = await page.evaluate(() => {
        const doc = typeof document !== 'undefined' ? document : null;
        if (!doc || !doc.body) return '';
        const visible = typeof doc.body.innerText === 'string' ? doc.body.innerText : '';
        return visible !== '' ? visible : String(doc.body.textContent ?? '');
      });
      probe.bodyText = typeof text === 'string' ? text : '';
    } else if (typeof page.content === 'function') {
      probe.bodyText = htmlToText(String((await page.content()) ?? ''));
    }
  } catch (error) {
    probeErrors.push(`body:${messageOf(error)}`);
  }

  const verdict = classifyResponse(probe);
  if (probeErrors.length > 0) {
    verdict.reasons = [...verdict.reasons, ...probeErrors.map((entry) => `probe-error:${entry}`)];
    verdict.signals.probeErrors = probeErrors;
  }
  if (typeof settings.logger?.debug === 'function' && verdict.blocked) {
    try {
      settings.logger.debug('challenge detected on page', {
        kind: verdict.kind,
        confidence: verdict.confidence,
        reasons: verdict.reasons,
        url: probe.url,
      });
    } catch {
      /* a logger must never break detection */
    }
  }
  return verdict;
}

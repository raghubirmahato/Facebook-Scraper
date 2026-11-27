/**
 * Browser-side DOM extraction kernel, plus the Node-side driver that runs it in a real page.
 *
 * Why one kernel instead of one `evaluate` callback per extractor
 * ---------------------------------------------------------------
 * Playwright serialises a function by source, so a callback cannot close over module helpers and
 * `new Function`/`eval` inside the page would be blocked by a CSP the moment this runs against the
 * real site. One self-contained kernel with a `mode` argument gives every extractor the same,
 * well-tested text/number/URL parsing without duplicating it four times or weakening the page.
 *
 * Resilient selectors
 * -------------------
 * Facebook's class names are generated and change without notice, so nothing here keys off a CSS
 * class. The kernel anchors on the stable parts of the markup: `role="article"`, `role="feed"`,
 * `role="listitem"`, `data-pagelet`, `data-ft`, `data-ad-preview="message"`, `abbr[data-utime]`,
 * `time[datetime]`, `aria-label` counts and plain `href` shapes (`/posts/<id>`, `story_fbid=<id>`,
 * `profile.php?id=<id>`, `/groups/<id>`). Every value is read through an ordered list of fallbacks,
 * and a missing signal yields null instead of a fabricated one.
 *
 * The kernel never throws for markup reasons: absent containers produce empty results, malformed
 * `data-ft` JSON is ignored, and hostile attribute values are length-bounded before parsing.
 *
 * Result shape (all modes)
 * ------------------------
 * `{ items: RawEntity[], posts: RawEntity[], meta: {...} }` where a raw entity is a plain object that
 * `normalizeEntity` maps onto the canonical C5 record. `posts` is only populated by the
 * `auto`/`group`/`page` modes (a group's feed).
 */
import { isPlainDataObject } from '../graphql/index.js';

/** Modes the kernel understands. `auto` resolves to `group` or `page` from the page URL/markup. */
export const EXTRACTOR_MODES = Object.freeze(['profile', 'friends', 'timeline', 'auto', 'group', 'page']);

/** Hard ceiling on entities returned from one extraction (protects a 24/7 daemon from a runaway page). */
export const DEFAULT_MAX_ITEMS = 200;

/**
 * Run one extraction mode in the page and validate what came back.
 *
 * @param {import('playwright').Page} page
 * @param {'profile'|'friends'|'timeline'|'auto'|'group'|'page'} mode
 * @param {{ baseUrl?: string|null, max?: number|null, parentId?: string|null }} [options]
 * @returns {Promise<{ items: Array<Record<string, unknown>>, posts: Array<Record<string, unknown>>, meta: Record<string, unknown> }>}
 */
export async function runExtractor(page, mode, options = {}) {
  if (!page || typeof page !== 'object' || typeof page.evaluate !== 'function') {
    throw new TypeError('runExtractor: a Playwright Page is required');
  }
  if (typeof mode !== 'string' || !EXTRACTOR_MODES.includes(mode)) {
    throw new TypeError(`runExtractor: mode must be one of ${EXTRACTOR_MODES.join(', ')} (got ${String(mode)})`);
  }
  const opts = options ?? {};
  if (typeof opts !== 'object' || Array.isArray(opts)) {
    throw new TypeError('runExtractor: options must be an object');
  }
  const payload = {
    mode,
    baseUrl: typeof opts.baseUrl === 'string' ? opts.baseUrl : '',
    max: Number.isInteger(opts.max) && opts.max > 0 ? opts.max : DEFAULT_MAX_ITEMS,
    parentId: typeof opts.parentId === 'string' ? opts.parentId : '',
  };

  let raw;
  try {
    raw = await page.evaluate(domKernel, payload);
  } catch (error) {
    const wrapped = new Error(`DOM ${mode} extraction failed: ${error && error.message ? error.message : String(error)}`);
    wrapped.cause = error;
    throw wrapped;
  }
  if (!raw || typeof raw !== 'object') {
    throw new Error(`DOM ${mode} extraction returned no result (page may have navigated away)`);
  }

  const items = Array.isArray(raw.items) ? raw.items.filter((item) => isPlainDataObject(item)) : [];
  const posts = Array.isArray(raw.posts) ? raw.posts.filter((item) => isPlainDataObject(item)) : [];
  const meta = isPlainDataObject(raw.meta) ? raw.meta : {};
  return { items, posts, meta };
}

/**
 * The self-contained browser-side kernel.
 *
 * IMPORTANT: this function is serialised by Playwright and evaluated in the page, so it must not
 * reference anything from this module's scope. Everything it needs is declared inside.
 *
 * @param {{ mode: string, baseUrl: string, max: number, parentId: string }} payload
 */
function domKernel(payload) {
  var MODE = payload && typeof payload.mode === 'string' ? payload.mode : '';
  var MAX_ITEMS = payload && typeof payload.max === 'number' && payload.max > 0 ? payload.max : 200;
  var EXTRA_PARENT_ID = payload && typeof payload.parentId === 'string' ? payload.parentId : '';
  var BASE_URL = payload && typeof payload.baseUrl === 'string' && payload.baseUrl !== '' ? payload.baseUrl : '';
  var DOC = document;
  var LOCATION = window.location;

  // ---------------------------------------------------------------------------------------------
  // primitives
  // ---------------------------------------------------------------------------------------------

  function clean(value) {
    if (typeof value !== 'string') return '';
    return value
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/[\s\u00a0\u202f\u200b\u200e\u200f]+/g, ' ')
      .trim();
  }

  function attr(element, name) {
    if (!element || typeof element.getAttribute !== 'function') return '';
    try {
      var value = element.getAttribute(name);
      return typeof value === 'string' ? value : '';
    } catch (error) {
      return '';
    }
  }

  function textOf(node) {
    if (!node) return '';
    var text = typeof node.textContent === 'string' ? node.textContent : '';
    return clean(text);
  }

  function queryAll(root, selector) {
    if (!root || typeof root.querySelectorAll !== 'function') return [];
    try {
      return Array.prototype.slice.call(root.querySelectorAll(selector));
    } catch (error) {
      return [];
    }
  }

  function first(root, selectors) {
    for (var i = 0; i < selectors.length; i += 1) {
      var found = queryAll(root, selectors[i]);
      if (found.length) return found[0];
    }
    return null;
  }

  function isInside(element, selectorList) {
    if (!element || typeof element.closest !== 'function') return false;
    try {
      return element.closest(selectorList) !== null;
    } catch (error) {
      return false;
    }
  }

  function baseHref() {
    return typeof DOC.baseURI === 'string' && DOC.baseURI !== '' ? DOC.baseURI : LOCATION.href;
  }

  function absUrl(value) {
    if (typeof value !== 'string') return '';
    var text = value.trim();
    if (text === '' || text.length > 4096) return '';
    if (/^javascript:/i.test(text)) return '';
    try {
      return new URL(text, baseHref()).href;
    } catch (error) {
      return '';
    }
  }

  function styleImage(element) {
    if (!element) return '';
    var style = attr(element, 'style');
    if (!style) return '';
    var match = /url\((['"]?)([^'")]+)\1\)/i.exec(style);
    return match ? match[2] : '';
  }

  /** Best image URL from an `img`, an SVG `image`, a background-image div, or a wrapper. */
  function anyImageUrl(element) {
    if (!element) return '';
    var tag = (element.tagName || '').toLowerCase();
    if (tag === 'img') return imgUrl(element);
    if (tag === 'image') {
      return absUrl(attr(element, 'href') || attr(element, 'xlink:href'));
    }
    var background = styleImage(element);
    if (background) {
      var resolved = absUrl(background);
      if (resolved) return resolved;
    }
    var nested = first(element, ['img', 'image']);
    return nested ? anyImageUrl(nested) : '';
  }

  function imgUrl(img) {
    if (!img) return '';
    var candidates = [attr(img, 'src'), attr(img, 'data-src'), attr(img, 'data-img-src'), attr(img, 'data-imgperflogname')];
    var srcset = attr(img, 'srcset');
    if (srcset) {
      var part = srcset.split(',')[0] || '';
      candidates.push(part.trim().split(/\s+/)[0] || '');
    }
    candidates.push(styleImage(img));
    for (var i = 0; i < candidates.length; i += 1) {
      var value = typeof candidates[i] === 'string' ? candidates[i].trim() : '';
      if (value === '' || /^data:/i.test(value)) continue;
      var resolved = absUrl(value);
      if (resolved) return resolved;
    }
    return '';
  }

  function firstNonEmptyText(root, selectors, options) {
    var settings = options || {};
    var minLength = typeof settings.minLength === 'number' ? settings.minLength : 1;
    var maxLength = typeof settings.maxLength === 'number' ? settings.maxLength : 5000;
    var reject = Array.isArray(settings.reject) ? settings.reject : [];
    for (var s = 0; s < selectors.length; s += 1) {
      var nodes = queryAll(root, selectors[s]);
      for (var i = 0; i < nodes.length && i < 6; i += 1) {
        var text = textOf(nodes[i]);
        if (text.length < minLength || text.length > maxLength) continue;
        var lower = text.toLowerCase();
        var rejected = false;
        for (var r = 0; r < reject.length; r += 1) {
          if (lower === reject[r]) {
            rejected = true;
            break;
          }
        }
        if (rejected) continue;
        return text;
      }
    }
    return '';
  }

  // ---------------------------------------------------------------------------------------------
  // numbers and ids
  // ---------------------------------------------------------------------------------------------

  var MULTIPLIERS = { k: 1000, m: 1000000, b: 1000000000 };

  /** "1,248" -> 1248, "3.2K" -> 3200, "128K members" -> 128000, "no comments" -> null. */
  function parseCount(raw) {
    if (typeof raw !== 'string') return null;
    var text = clean(raw).replace(/['\u00a0\u202f ]/g, '');
    if (text === '') return null;
    var match = /^([0-9][0-9.,]*)\s*([KkMmBb])?/.exec(text);
    if (!match) return null;
    var number = match[1];
    if (number.indexOf(',') !== -1) {
      if (/^[0-9]{1,3}(,[0-9]{3})+(\.[0-9]+)?$/.test(number)) number = number.replace(/,/g, '');
      else number = number.replace(/,/g, '.');
    }
    var value = parseFloat(number);
    if (!isFinite(value)) return null;
    var letter = (match[2] || '').toLowerCase();
    if (MULTIPLIERS[letter]) value = value * MULTIPLIERS[letter];
    return Math.round(value);
  }

  function escapeRegex(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  /** The number written immediately before one of the keywords, in text that reads "142 reactions". */
  function numberBeforeKeyword(text, keywords) {
    if (!text) return null;
    for (var i = 0; i < keywords.length; i += 1) {
      var pattern = new RegExp(
        '([0-9][0-9.,\\u00a0\\u202f ]*[KkMmBb]?)\\s*' + escapeRegex(keywords[i]) + '(?:s|es)?\\b',
        'i',
      );
      var match = pattern.exec(text);
      if (!match) continue;
      var value = parseCount(match[1]);
      if (value !== null) return value;
    }
    return null;
  }

  /**
   * Find a "N <keyword>" count anywhere inside `root`, preferring aria-labels (the accessible text
   * Facebook keeps coherent) over rendered text.
   */
  function countFor(root, keywords) {
    if (!root) return null;
    var labelled = queryAll(root, '[aria-label]');
    var i;
    for (i = 0; i < labelled.length && i < 1500; i += 1) {
      var label = attr(labelled[i], 'aria-label');
      if (!label || label.length > 200) continue;
      var ariaValue = numberBeforeKeyword(label, keywords);
      if (ariaValue !== null) return ariaValue;
    }
    var nodes = queryAll(root, 'span, a, li, strong, b, div[role="button"], div[data-testid]');
    for (i = 0; i < nodes.length && i < 4000; i += 1) {
      var text = textOf(nodes[i]);
      if (!text || text.length > 120) continue;
      var value = numberBeforeKeyword(text, keywords);
      if (value !== null) return value;
    }
    return null;
  }

  /** Numeric Facebook id from a URL: `profile.php?id=`, `/user/<id>`, `/100001234`, `fb://profile/<id>`. */
  function numericIdFromUrl(value) {
    var text = typeof value === 'string' ? value : '';
    if (text === '' || text.length > 4096) return '';
    var match;
    match = /(?:[?&#/])id=([0-9]{3,})/i.exec(text);
    if (match) return match[1];
    match = /fb:\/\/profile\/([0-9]+)/i.exec(text);
    if (match) return match[1];
    match = /\/(?:user|profile|people)\/([0-9]+)/i.exec(text);
    if (match) return match[1];
    match = /:\/\/[^/]+\/([0-9]{5,})(?:[/?#]|$)/i.exec(text);
    if (match) return match[1];
    return '';
  }

  var RESERVED_FIRST_SEGMENTS = [
    'groups',
    'pages',
    'watch',
    'marketplace',
    'friends',
    'photo',
    'photos',
    'permalink',
    'permalink.php',
    'story',
    'story.php',
    'sharer',
    'login',
    'login.php',
    'checkpoint',
    'settings',
    'messages',
    'notifications',
  ];

  function usernameFromUrl(value) {
    var absolute = absUrl(value || LOCATION.href);
    if (!absolute) return '';
    try {
      var url = new URL(absolute);
      var path = url.pathname.replace(/^\/+/, '').replace(/\/+$/, '');
      if (path === '') return '';
      var segments = path.split('/');
      var head = segments[0];
      if (/^profile\.php$/i.test(head)) return clean(url.searchParams.get('username') || '');
      for (var i = 0; i < RESERVED_FIRST_SEGMENTS.length; i += 1) {
        if (RESERVED_FIRST_SEGMENTS[i].toLowerCase() === head.toLowerCase()) return '';
      }
      if (!/^[A-Za-z0-9._-]{2,80}$/.test(head)) return '';
      if (/^[0-9]+$/.test(head)) return '';
      if (/\.html?$/i.test(head)) return '';
      return head;
    } catch (error) {
      return '';
    }
  }

  // ---------------------------------------------------------------------------------------------
  // post identity, text, timestamp, media
  // ---------------------------------------------------------------------------------------------

  function postIdFromHref(href) {
    var text = typeof href === 'string' ? href : '';
    if (!text) return '';
    var match;
    match = /\/posts\/([A-Za-z0-9_.-]{3,})/i.exec(text);
    if (match) return match[1];
    match = /[?&]story_fbid=([A-Za-z0-9_.-]{3,})/i.exec(text);
    if (match) return match[1];
    match = /\/permalink\/([A-Za-z0-9_.-]{3,})/i.exec(text);
    if (match) return match[1];
    match = /[?&]fbid=([A-Za-z0-9_.-]{3,})/i.exec(text);
    if (match) return match[1];
    return '';
  }

  var PERMALINK_PATTERNS = [
    /\/posts\/[A-Za-z0-9_.-]{3,}/i,
    /[?&]story_fbid=/i,
    /\/permalink\/[A-Za-z0-9_.-]{3,}/i,
    /[?&]fbid=/i,
  ];

  function dataFtId(article) {
    var raw = attr(article, 'data-ft') || attr(first(article, ['[data-ft]']), 'data-ft');
    if (!raw || raw.length > 8000) return '';
    var parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      return '';
    }
    if (!parsed || typeof parsed !== 'object') return '';
    var keys = ['top_level_post_id', 'mf_story_key', 'story_fbid', 'post_id'];
    for (var i = 0; i < keys.length; i += 1) {
      var value = parsed[keys[i]];
      if (typeof value === 'string' && value.trim() !== '') return value.trim();
      if (typeof value === 'number' && isFinite(value)) return String(value);
    }
    return '';
  }

  function postPermalink(article) {
    var id = clean(attr(article, 'data-story-key')) || clean(attr(article, 'data-story-id')) || clean(attr(article, 'data-post-id'));
    if (id === '') id = dataFtId(article);
    var url = '';
    var links = queryAll(article, 'a[href]');
    for (var p = 0; p < PERMALINK_PATTERNS.length && url === ''; p += 1) {
      for (var i = 0; i < links.length; i += 1) {
        var href = links[i].href || attr(links[i], 'href');
        if (!href || !PERMALINK_PATTERNS[p].test(href)) continue;
        var candidate = postIdFromHref(href);
        if (candidate === '') continue;
        if (id === '') id = candidate;
        url = absUrl(href);
        break;
      }
    }
    if (id === '') {
      var elementId = clean(attr(article, 'id'));
      if (/^[0-9]{4,}$/.test(elementId)) id = elementId;
    }
    return { id: id, url: url };
  }

  function looksLikeTimestamp(text) {
    if (!text) return false;
    if (/(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i.test(text)) return true;
    if (/\d{1,2}:\d{2}/.test(text)) return true;
    if (/(?:yesterday|just now|\d+\s*(?:s|m|h|d|w)\b|minute|hour|day|week|month|year)/i.test(text)) return true;
    return false;
  }

  function postTimestamp(article) {
    var abbr = first(article, ['abbr[data-utime]', 'abbr[data-visualcompletion][data-utime]']);
    if (abbr) {
      var seconds = parseInt(attr(abbr, 'data-utime'), 10);
      if (isFinite(seconds) && seconds > 0) {
        try {
          return new Date(seconds * 1000).toISOString();
        } catch (error) {
          /* fall through to the other sources */
        }
      }
    }
    var time = first(article, ['time[datetime]']);
    if (time) {
      var datetime = attr(time, 'datetime');
      if (datetime) return datetime;
    }
    var labelled = queryAll(article, '[aria-label]');
    for (var i = 0; i < labelled.length && i < 60; i += 1) {
      var label = attr(labelled[i], 'aria-label');
      if (label && label.length <= 120 && looksLikeTimestamp(label)) return label;
    }
    var textNode = first(article, ['a[href*="/posts/"] span', 'a[href*="story_fbid="] span', 'a[href*="/permalink/"] span']);
    if (textNode) {
      var text = textOf(textNode);
      if (text) return text;
    }
    return '';
  }

  function postText(article) {
    var primary = firstNonEmptyText(
      article,
      ['[data-ad-preview="message"]', '[data-ad-comet-preview="message"]', '[data-ad-rendering-role="story_message"]'],
      { minLength: 2, maxLength: 5000 },
    );
    if (primary) return primary;
    var blocks = queryAll(article, 'div[dir="auto"], span[dir="auto"]');
    var best = '';
    for (var i = 0; i < blocks.length && i < 150; i += 1) {
      var block = blocks[i];
      if (!block) continue;
      if (isInside(block, 'header, h1, h2, h3, h4, time, abbr')) continue;
      if (isInside(block, 'a[href*="/posts/"]')) continue;
      var text = textOf(block);
      if (text.length < 3 || text.length > 5000) continue;
      if (text.length > best.length) best = text;
    }
    return best;
  }

  function isAvatarImage(img) {
    if (!img) return true;
    var width = parseInt(attr(img, 'width'), 10);
    var height = parseInt(attr(img, 'height'), 10);
    if (isFinite(width) && width > 0 && width < 48) return true;
    if (isFinite(height) && height > 0 && height < 48) return true;
    var className = attr(img, 'class');
    if (/avatar|profilepic|profile-picture/i.test(className)) return true;
    if (isInside(img, 'a[data-hovercard*="user.php"], a[data-hovercard*="page.php"], [aria-label*="profile picture" i], [role="banner"]')) {
      return true;
    }
    return false;
  }

  function postMedia(article) {
    var urls = [];
    var mediaType = '';

    function push(value, type) {
      if (urls.length >= 16) return;
      if (typeof value !== 'string' || value === '' || /^data:/i.test(value)) return;
      var url = absUrl(value);
      if (!url) return;
      for (var i = 0; i < urls.length; i += 1) {
        if (urls[i].uri === url) return;
      }
      urls.push({ uri: url, type: type || 'image' });
      if (type === 'video') mediaType = 'video';
      else if (mediaType === '') mediaType = 'image';
    }

    var i;
    var anchors = queryAll(article, 'a[href*="/photo"], a[href*="photo.php"], a[href*="/watch"], a[href*="/videos/"]');
    for (i = 0; i < anchors.length && urls.length < 16; i += 1) {
      var nested = first(anchors[i], ['img', 'image']);
      var nestedUrl = anyImageUrl(nested);
      if (nestedUrl) push(nestedUrl, 'image');
    }

    var videos = queryAll(article, 'video[src], video source[src]');
    for (i = 0; i < videos.length; i += 1) push(attr(videos[i], 'src'), 'video');

    if (urls.length === 0) {
      var images = queryAll(article, 'img');
      for (i = 0; i < images.length && urls.length < 16; i += 1) {
        if (isAvatarImage(images[i])) continue;
        var imageUrl = imgUrl(images[i]);
        if (imageUrl) push(imageUrl, 'image');
      }
    }
    return { urls: urls, mediaType: mediaType };
  }

  function postAuthor(article) {
    var header = first(article, ['header']);
    var scope = header || article;
    var link = first(scope, [
      'h3 a[href]',
      'h4 a[href]',
      'strong a[href]',
      'a[data-hovercard*="user.php"]',
      'a[data-hovercard*="page.php"]',
      'a[href*="/profile.php"]',
    ]);
    if (!link) link = first(scope, ['a[href]']);
    if (!link) return { authorId: '', authorName: '', authorUrl: '' };
    var href = link.href || attr(link, 'href');
    var name = textOf(link);
    if (!name) name = clean(attr(link, 'aria-label'));
    var authorId = numericIdFromUrl(href || '');
    if (authorId === '') authorId = numericIdFromUrl(attr(link, 'data-hovercard'));
    return { authorId: authorId, authorName: name, authorUrl: absUrl(href || '') };
  }

  // ---------------------------------------------------------------------------------------------
  // extraction modes
  // ---------------------------------------------------------------------------------------------

  function result(items, posts, meta) {
    return { items: items, posts: posts || [], meta: meta || {} };
  }

  function detectLoginWall() {
    var path = LOCATION && typeof LOCATION.pathname === 'string' ? LOCATION.pathname : '';
    var search = LOCATION && typeof LOCATION.search === 'string' ? LOCATION.search : '';
    if (/(?:^|\/)checkpoint(?:\/|$)/i.test(path)) return 'checkpoint';
    if (/(?:^|\/)login(?:\.php)?(?:\/|$)/i.test(path) && /(?:next|next_url)=/i.test(search)) return 'login';
    if (first(DOC, ['form#login_form', 'input[name="pass"]', '[data-testid="royal_login_form"]'])) return 'login-form';
    return null;
  }

  function baseMeta(extra) {
    var meta = {
      url: LOCATION.href,
      title: clean(DOC.title),
      loginWall: detectLoginWall(),
      extractedAt: new Date().toISOString(),
    };
    if (extra && typeof extra === 'object') {
      var keys = Object.keys(extra);
      for (var i = 0; i < keys.length; i += 1) meta[keys[i]] = extra[keys[i]];
    }
    return meta;
  }

  // --- profile ---------------------------------------------------------------------------------

  function profileNumericId() {
    var candidate = clean(attr(first(DOC, ['meta[property="fb:profile_id"]', 'meta[name="fb:profile_id"]']), 'content'));
    if (/^[0-9]{5,}$/.test(candidate)) return candidate;

    var dataElement = first(DOC, ['[data-profile-id]', '[data-user-id]', 'body[data-profileid]']);
    if (dataElement) {
      candidate =
        clean(attr(dataElement, 'data-profile-id')) ||
        clean(attr(dataElement, 'data-user-id')) ||
        clean(attr(dataElement, 'data-profileid'));
      if (/^[0-9]{5,}$/.test(candidate)) return candidate;
    }

    var appLink = clean(attr(first(DOC, ['meta[property="al:android:url"]', 'meta[property="al:ios:url"]']), 'content'));
    if (appLink) {
      var appMatch = /profile\/([0-9]{5,})/i.exec(appLink);
      if (appMatch) return appMatch[1];
    }

    var canonical = clean(attr(first(DOC, ['link[rel="canonical"]']), 'href'));
    var ogUrl = clean(attr(first(DOC, ['meta[property="og:url"]']), 'content'));
    candidate =
      numericIdFromUrl(canonical) || numericIdFromUrl(ogUrl) || numericIdFromUrl(LOCATION.href);
    if (candidate) return candidate;

    var scripts = queryAll(DOC, 'script');
    for (var i = 0; i < scripts.length && i < 300; i += 1) {
      var text = typeof scripts[i].textContent === 'string' ? scripts[i].textContent : '';
      if (text === '' || text.length > 500000) continue;
      var scriptMatch = /"(?:userID|USER_ID|profile_id|profileId|account_id)"\s*:\s*"([0-9]{5,})"/.exec(text);
      if (scriptMatch) return scriptMatch[1];
    }
    return '';
  }

  function extractProfile() {
    var main = DOC.querySelector('[role="main"]') || DOC.body;
    var scope = first(main, ['[data-pagelet="ProfileTilesFeed_0"]', '[data-pagelet^="ProfileTile"]']) || main;

    var numericId = profileNumericId();
    var canonical = clean(attr(first(DOC, ['link[rel="canonical"]']), 'href'));
    var ogUrl = clean(attr(first(DOC, ['meta[property="og:url"]']), 'content'));
    var pageUrl = absUrl(canonical) || absUrl(ogUrl) || LOCATION.href;
    var username = usernameFromUrl(pageUrl) || usernameFromUrl(LOCATION.href);

    var name = firstNonEmptyText(scope, ['h1'], { minLength: 1, maxLength: 500 });
    if (name === '') name = firstNonEmptyText(DOC, ['h1'], { minLength: 1, maxLength: 500 });
    if (name === '') {
      name = clean(attr(first(DOC, ['meta[property="og:title"]']), 'content')).replace(/\s*\|\s*Facebook\s*$/i, '');
    }
    if (name === '') name = clean(DOC.title).replace(/\s*\|\s*Facebook\s*$/i, '');

    var bio = firstNonEmptyText(
      scope,
      [
        '[data-ad-preview="message"]',
        '[data-pagelet*="ProfileTile"] [dir="auto"]',
        '[aria-label="Intro"] [dir="auto"]',
        '[dir="auto"]',
      ],
      { minLength: 4, maxLength: 2000, reject: ['intro', 'about', 'details', 'photos', 'friends'] },
    );
    if (bio === '') {
      bio = clean(attr(first(DOC, ['meta[name="description"]']), 'content'));
    }

    var followers = countFor(scope, ['follower', 'subscriber']);
    var friends = countFor(scope, ['friend']);
    var photoCount = countFor(scope, ['photo']);

    var avatar = anyImageUrl(
      first(main, [
        '[data-pagelet="ProfilePhoto"] img',
        '[data-pagelet="ProfilePhoto"] image',
        '[aria-label*="Profile picture" i] img',
        '[aria-label*="Profile picture" i] image',
      ]),
    );
    if (avatar === '') avatar = anyImageUrl(first(main, ['[data-pagelet="ProfilePhoto"]', '[aria-label*="Profile picture" i]']));

    var cover = anyImageUrl(
      first(main, ['[data-pagelet*="CoverPhoto"] img', '[data-pagelet*="CoverPhoto"] image', '[aria-label*="Cover photo" i] img']),
    );
    if (cover === '') cover = anyImageUrl(first(main, ['[data-pagelet*="CoverPhoto"]', '[aria-label*="Cover photo" i]']));

    var photos = [];
    var photoNodes = queryAll(main, 'a[href*="/photos/"] img, a[href*="/photo/"] img, a[href*="photo.php"] img');
    for (var i = 0; i < photoNodes.length && photos.length < 12; i += 1) {
      var photoUrl = imgUrl(photoNodes[i]);
      if (!photoUrl) continue;
      var duplicate = false;
      for (var p = 0; p < photos.length; p += 1) {
        if (photos[p].uri === photoUrl) duplicate = true;
      }
      if (!duplicate) photos.push({ uri: photoUrl, type: 'image' });
    }

    var hasTiles = first(main, ['[data-pagelet="ProfileTilesFeed_0"]', '[data-pagelet^="ProfileTile"]']) !== null;
    var hasProfilePhoto = first(main, ['[data-pagelet="ProfilePhoto"]', '[aria-label*="Profile picture" i]']) !== null;
    var looksLikeProfile =
      numericId !== '' || (name !== '' && (hasTiles || hasProfilePhoto || followers !== null || friends !== null));
    if (!looksLikeProfile) {
      return result([], [], baseMeta({ extractor: 'profile', skipped: 'not-a-profile-page', records: 0 }));
    }

    var id = numericId || username;
    if (id === '') {
      return result([], [], baseMeta({ extractor: 'profile', skipped: 'no-id', records: 0 }));
    }

    var mediaUrls = [];
    if (cover) mediaUrls.push({ uri: cover, type: 'image' });
    for (var m = 0; m < photos.length; m += 1) mediaUrls.push(photos[m]);

    var entity = {
      id: id,
      name: name,
      username: username,
      url: pageUrl,
      bio: bio,
      // The canonical normaliser reads counts through nested `*.count` paths, so emit the shape it
      // understands instead of a bare number that would be silently dropped.
      followers: followers === null ? null : { count: followers },
      friends: friends === null ? null : { count: friends },
      photoCount: photoCount,
      thumbnailUrl: avatar,
      verified: first(scope, ['[aria-label*="Verified" i]', 'svg[aria-label*="Verified" i]']) !== null,
      mediaUrls: mediaUrls,
    };
    return result([entity], [], baseMeta({ extractor: 'profile', records: 1, numericId: numericId || null }));
  }

  // --- friends ---------------------------------------------------------------------------------

  /**
   * Proof that the document is a friends surface.
   *
   * A bare `a[href*="profile.php"]` scan is not enough: profile links appear in post headers, group
   * feeds and sidebars, and treating those as friends would fabricate records. The list is only read
   * when the URL, a heading or a friends-list container says this really is the friends page.
   */
  function looksLikeFriendsPage(main) {
    var path = '';
    var search = '';
    try {
      var url = new URL(LOCATION.href);
      path = url.pathname;
      search = url.search;
    } catch (error) {
      path = typeof LOCATION.pathname === 'string' ? LOCATION.pathname : '';
      search = typeof LOCATION.search === 'string' ? LOCATION.search : '';
    }
    if (/\/friends(?:\/|$)/i.test(path)) return true;
    if (/\/friends\.php/i.test(path)) return true;
    if (/(?:^|[?&])sk=friends(?:&|$)/i.test(search)) return true;

    if (
      first(main, [
        '[aria-label*="Friends list" i]',
        '[aria-label*="All friends" i]',
        '[data-pagelet*="FriendList"]',
        '[data-pagelet*="Friends"]',
      ]) !== null
    ) {
      return true;
    }
    var headings = queryAll(main, 'h1, h2, h3, [role="heading"]');
    for (var i = 0; i < headings.length && i < 20; i += 1) {
      if (/\bfriends\b/i.test(textOf(headings[i]))) return true;
    }
    return false;
  }

  function friendRowId(element, anchor) {
    var elements = [element, anchor];
    var attributeNames = ['data-id', 'data-profileid', 'data-userid', 'data-hovercard', 'data-hovercard-url', 'ajaxify'];
    for (var e = 0; e < elements.length; e += 1) {
      var node = elements[e];
      if (!node) continue;
      for (var a = 0; a < attributeNames.length; a += 1) {
        var raw = attr(node, attributeNames[a]);
        if (!raw) continue;
        if (attributeNames[a] === 'data-id' && /^[0-9]{5,}$/.test(raw)) return raw;
        var fromAttribute = numericIdFromUrl(raw);
        if (fromAttribute) return fromAttribute;
      }
      var href = node.href || absUrl(attr(node, 'href'));
      var fromHref = numericIdFromUrl(href || '');
      if (fromHref) return fromHref;
    }
    return '';
  }

  function friendRowName(row, anchor) {
    var candidates = [];
    var nested = first(row, ['span', 'div[dir="auto"]', 'strong']);
    if (nested) candidates.push(textOf(nested));
    if (anchor) {
      candidates.push(textOf(anchor));
      candidates.push(clean(attr(anchor, 'aria-label')));
    }
    candidates.push(textOf(row));
    for (var i = 0; i < candidates.length; i += 1) {
      var value = clean(candidates[i]);
      if (value === '') continue;
      return value;
    }
    return '';
  }

  function extractFriends() {
    var main = DOC.querySelector('[role="main"]') || DOC.body;
    if (!looksLikeFriendsPage(main)) {
      return result([], [], baseMeta({ extractor: 'friends', skipped: 'not-a-friends-page', records: 0 }));
    }
    var items = [];
    var seen = Object.create(null);

    function addRow(row) {
      if (!row || items.length >= MAX_ITEMS) return;
      var anchor = row.tagName === 'A' ? row : first(row, ['a[href]']);
      var id = friendRowId(row, anchor);
      if (id === '' || seen[id]) return;
      var name = friendRowName(row, anchor);
      if (name === '') return;
      var href = anchor ? anchor.href || absUrl(attr(anchor, 'href')) : '';
      seen[id] = true;
      items.push({
        id: id,
        name: name,
        url: absUrl(href || ''),
        thumbnailUrl: anyImageUrl(first(row, ['img', 'image'])),
      });
    }

    var rows = queryAll(main, '[role="list"] [role="listitem"]');
    if (!rows.length) rows = queryAll(main, '[role="listitem"]');
    if (!rows.length) rows = queryAll(main, '[data-pagelet*="FriendList"] > div, [data-pagelet*="Friends"] > div');
    for (var i = 0; i < rows.length; i += 1) addRow(rows[i]);

    if (!items.length) {
      var anchors = queryAll(
        main,
        'a[data-hovercard*="user.php"], a[data-hovercard*="profile.php"], a[href*="profile.php?"], a[href*="/friends/"]',
      );
      for (var j = 0; j < anchors.length; j += 1) {
        // A profile link inside a story or a feed entry is an author, never a friend.
        if (isInside(anchors[j], '[role="article"], [role="feed"]')) continue;
        addRow(anchors[j]);
      }
    }

    var nextElement = first(main, [
      'a[rel="next"]',
      'a[aria-label*="Next" i]',
      'a[href*="cursor="]',
      'a[href*="page="]',
    ]);
    var nextUrl = nextElement ? absUrl(nextElement.href || attr(nextElement, 'href')) : '';
    var hasMore =
      nextElement !== null ||
      first(main, ['[role="progressbar"]', '[aria-label*="Loading" i]', '[aria-label*="See all friends" i]', '[aria-label*="More friends" i]']) !== null;
    var cursor = clean(attr(first(main, ['[data-cursor]']), 'data-cursor'));
    if (cursor === '' && nextUrl) {
      try {
        cursor = clean(new URL(nextUrl).searchParams.get('cursor') || '');
      } catch (error) {
        cursor = '';
      }
    }

    return result(items, [], baseMeta({
      extractor: 'friends',
      records: items.length,
      seen: queryAll(main, '[role="listitem"]').length,
      nextUrl: nextUrl || null,
      hasMore: hasMore,
      cursor: cursor || null,
    }));
  }

  // --- timeline (and a group/page feed) --------------------------------------------------------

  function collectArticles(scope) {
    var articles = queryAll(scope, '[role="article"]');
    if (!articles.length) articles = queryAll(scope, '[data-pagelet*="Timeline"] [data-ft]');
    return articles;
  }

  function extractPostsFrom(scope, parentId, limit) {
    var posts = [];
    var seen = Object.create(null);
    var articles = collectArticles(scope);
    for (var i = 0; i < articles.length && posts.length < limit; i += 1) {
      var article = articles[i];
      var parentArticle = article.parentElement ? article.parentElement.closest('[role="article"]') : null;
      if (parentArticle) continue;
      var permalink = postPermalink(article);
      if (!permalink.id || seen[permalink.id]) continue;
      seen[permalink.id] = true;
      var media = postMedia(article);
      var author = postAuthor(article);
      var reactions = countFor(article, ['reaction']);
      var comments = countFor(article, ['comment']);
      var shares = countFor(article, ['share']);
      var post = {
        id: permalink.id,
        url: permalink.url || '',
        text: postText(article),
        timestamp: postTimestamp(article),
        // Nested count objects: the canonical field table maps `reactions.count`, not `reactions`.
        reactions: reactions === null ? null : { count: reactions },
        comments: comments === null ? null : { count: comments },
        shares: shares === null ? null : { count: shares },
        mediaUrls: media.urls,
        mediaType: media.mediaType,
        author: { id: author.authorId, name: author.authorName },
        parentId: parentId || '',
      };
      if (media.urls.length) post.thumbnailUrl = media.urls[0].uri;
      posts.push(post);
    }
    return posts;
  }

  function extractTimeline() {
    var main = DOC.querySelector('[role="main"]') || DOC.body;
    var scope = first(main, ['[role="feed"]', '[data-pagelet*="Timeline"]']) || main;
    var posts = extractPostsFrom(scope, EXTRA_PARENT_ID, MAX_ITEMS);
    return result(posts, posts, baseMeta({
      extractor: 'timeline',
      records: posts.length,
      articles: collectArticles(scope).length,
    }));
  }

  // --- groups and pages ------------------------------------------------------------------------

  function detectKind(hint) {
    if (hint === 'group' || hint === 'page') return hint;
    var path = '';
    try {
      path = new URL(LOCATION.href).pathname;
    } catch (error) {
      path = typeof LOCATION.pathname === 'string' ? LOCATION.pathname : '';
    }
    if (/^\/groups\//i.test(path)) return 'group';
    if (/^\/(?:pages|pg)\//i.test(path)) return 'page';
    if (first(DOC, ['meta[property="fb:page_id"]'])) return 'page';
    if (first(DOC, ['meta[property="fb:group_id"]'])) return 'group';
    return 'page';
  }

  function groupOrPageId(kind) {
    var path = '';
    try {
      path = new URL(LOCATION.href).pathname;
    } catch (error) {
      path = typeof LOCATION.pathname === 'string' ? LOCATION.pathname : '';
    }
    var match;
    if (kind === 'group') {
      match = /\/groups\/([^/?#]+)/i.exec(path);
      if (match) {
        try {
          return decodeURIComponent(match[1]);
        } catch (error) {
          return match[1];
        }
      }
      var groupMeta = clean(attr(first(DOC, ['meta[property="fb:group_id"]']), 'content'));
      if (groupMeta) return groupMeta;
    }
    match = /\/pages\/[^/]+\/([0-9]{5,})/i.exec(path);
    if (match) return match[1];
    var pageMeta = clean(attr(first(DOC, ['meta[property="fb:page_id"]']), 'content'));
    if (pageMeta) return pageMeta;
    match = /^\/([0-9]{5,})(?:\/|$)/.exec(path);
    if (match) return match[1];
    var fromUrl = numericIdFromUrl(LOCATION.href);
    if (fromUrl) return fromUrl;
    match = /^\/([A-Za-z0-9._-]{2,120})\/?$/.exec(path);
    if (match && !/\.html?$/i.test(match[1])) return match[1];
    return '';
  }

  /**
   * Page-level proof that the document really is a group/page surface.
   *
   * `kind: 'auto'` must never invent a group/page record for a profile or a feed page, so a
   * detected kind is only accepted when the URL or the markup backs it. An explicit
   * `kind: 'group'|'page'` from the caller (a configured target) bypasses this gate.
   */
  function hasKindMarkup(kind) {
    if (kind === 'group') {
      if (
        first(DOC, [
          'meta[property="fb:group_id"]',
          '[data-pagelet*="GroupHeader"]',
          '[data-pagelet*="GroupFeed"]',
          '[role="group"]',
        ]) !== null
      ) {
        return true;
      }
      try {
        return /\/groups\//i.test(new URL(LOCATION.href).pathname);
      } catch (error) {
        return false;
      }
    }
    if (
      first(DOC, [
        'meta[property="fb:page_id"]',
        '[data-pagelet*="PageHeader"]',
        '[data-pagelet*="PageTransparencyCard"]',
        '[data-pagelet*="PageFeed"]',
      ]) !== null
    ) {
      return true;
    }
    try {
      return /^\/(?:pages|pg)\//i.test(new URL(LOCATION.href).pathname);
    } catch (error) {
      return false;
    }
  }

  function groupOrPageCategory(main) {
    var categoryLink = first(main, ['a[href*="/pages/category/"]', 'a[href*="/pages/category?"]']);
    if (categoryLink) {
      var fromLink = textOf(categoryLink);
      if (fromLink) return fromLink;
    }
    return firstNonEmptyText(main, ['[data-pagelet*="Category"]', '[aria-label="Category"]'], {
      minLength: 2,
      maxLength: 200,
    });
  }

  function extractGroupPage(mode) {
    var forcedKind = mode === 'group' || mode === 'page' ? mode : '';
    var kind = detectKind(forcedKind);
    if (forcedKind === '' && !hasKindMarkup(kind)) {
      return result([], [], baseMeta({
        extractor: 'group-page',
        kind: kind,
        skipped: 'not-a-group-or-page',
        records: 0,
      }));
    }
    var main = DOC.querySelector('[role="main"]') || DOC.body;
    var id = groupOrPageId(kind);

    var name = firstNonEmptyText(main, ['h1'], { minLength: 1, maxLength: 500 });
    if (name === '') {
      name = clean(attr(first(DOC, ['meta[property="og:title"]']), 'content')).replace(/\s*\|\s*Facebook\s*$/i, '');
    }
    var bio = firstNonEmptyText(
      main,
      [
        '[data-pagelet*="Description"] [dir="auto"]',
        '[data-pagelet*="About"] [dir="auto"]',
        '[data-pagelet*="GroupHeader"] [dir="auto"]',
        '[aria-label="About"] [dir="auto"]',
        '[dir="auto"]',
      ],
      { minLength: 4, maxLength: 2000, reject: ['about', 'description', 'details'] },
    );
    var memberCount = kind === 'group' ? countFor(main, ['member']) : countFor(main, ['follower', 'like']);
    var category = groupOrPageCategory(main);

    var cover = anyImageUrl(
      first(main, ['[data-pagelet*="CoverPhoto"] img', '[aria-label*="Cover photo" i] img', '[data-pagelet*="Cover"] image']),
    );
    if (cover === '') cover = anyImageUrl(first(main, ['[data-pagelet*="CoverPhoto"]', '[aria-label*="Cover photo" i]']));

    var entity = {
      id: id,
      name: name,
      url: LOCATION.href,
      bio: bio,
      memberCount: memberCount,
      category: category,
      thumbnailUrl: cover,
      mediaUrls: cover ? [{ uri: cover, type: 'image' }] : [],
    };
    if (id === '') {
      return result([], [], baseMeta({ extractor: kind, kind: kind, skipped: 'no-id', records: 0 }));
    }

    var posts = extractPostsFrom(main, id, MAX_ITEMS);
    return result([entity], posts, baseMeta({
      extractor: kind,
      kind: kind,
      records: 1,
      posts: posts.length,
    }));
  }

  // ---------------------------------------------------------------------------------------------
  // dispatch
  // ---------------------------------------------------------------------------------------------

  switch (MODE) {
    case 'profile':
      return extractProfile();
    case 'friends':
      return extractFriends();
    case 'timeline':
      return extractTimeline();
    case 'auto':
    case 'group':
    case 'page':
      return extractGroupPage(MODE);
    default:
      return result([], [], baseMeta({ extractor: MODE, error: 'unknown-mode' }));
  }
}

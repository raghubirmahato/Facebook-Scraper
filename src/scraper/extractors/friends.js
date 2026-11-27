/**
 * Friends extractor - canonical `friend` records plus the pagination hooks the engine needs.
 *
 * Facebook renders a friend list as `role="listitem"` rows (or, on older surfaces, as bare
 * profile anchors). Each row yields `id` / `name` / `url` / `thumbnailUrl`; rows without a
 * resolvable id are skipped instead of being keyed by name, because a name is not a stable
 * identifier and would corrupt checkpoint resume.
 *
 * The extractor only reads a page that proves it is a friends surface (`/friends` in the URL, a
 * "Friends" heading, or a friends-list container). Profile links appear in post headers, group
 * feeds and sidebars; harvesting those as "friends" would fabricate records, so they are ignored.
 *
 * Pagination: `meta.nextUrl` (the "Next"/cursor anchor), `meta.hasMore` (a progressbar, a
 * "See all friends"/"Loading" control, or the next anchor itself) and `meta.cursor` (a
 * `data-cursor` attribute or the `cursor` query parameter of `nextUrl`). The engine feeds
 * `nextUrl` back through the browser and calls the extractor again.
 *
 * @example
 * import { extractWithMeta } from './extractors/friends.js';
 * let url = target.url;
 * for (;;) {
 *   const { records, meta } = await extractWithMeta(page, { target, profileId });
 *   emit(records);
 *   if (!meta.hasMore || !meta.nextUrl) break;
 *   await page.goto(meta.nextUrl);
 * }
 */
import { runExtractor } from './dom-runtime.js';
import { assertPage, attachMeta, resolveContext, toCanonicalRecords } from './shared.js';

/** Extractor name (used in extraction metadata). */
export const EXTRACTOR_NAME = 'friends';

/** Canonical C5 record type this extractor produces. */
export const CANONICAL_TYPE = 'friend';

/**
 * Extract the friend rows and keep the pagination metadata separate from the records.
 *
 * @param {import('playwright').Page} page
 * @param {{ target?: (string|{id?: string, name?: string}|null), profileId?: (string|number|null), baseUrl?: string, now?: (Date|Function), max?: number, includeExtra?: boolean }} [options]
 * @returns {Promise<{ records: Array<Record<string, unknown>>, meta: { nextUrl: string|null, hasMore: boolean, cursor: string|null, [key: string]: unknown } }>}
 */
export async function extractWithMeta(page, options = {}) {
  const caller = 'friends.extract';
  assertPage(page, caller);
  const ctx = resolveContext(options, { caller });
  const { items, meta } = await runExtractor(page, 'friends', { baseUrl: ctx.baseUrl, max: ctx.max });
  const records = toCanonicalRecords(items, CANONICAL_TYPE, ctx);
  return {
    records,
    meta: {
      ...meta,
      extractor: EXTRACTOR_NAME,
      records: records.length,
      nextUrl: typeof meta.nextUrl === 'string' && meta.nextUrl !== '' ? meta.nextUrl : null,
      hasMore: meta.hasMore === true,
      cursor: typeof meta.cursor === 'string' && meta.cursor !== '' ? meta.cursor : null,
    },
  };
}

/**
 * Extract the canonical friend records for the currently rendered page of the list.
 *
 * @param {import('playwright').Page} page
 * @param {object} [options] see {@link extractWithMeta}
 * @returns {Promise<Array<Record<string, unknown>>>}
 */
export async function extract(page, options = {}) {
  const { records, meta } = await extractWithMeta(page, options);
  return attachMeta(records, meta);
}

export default extract;

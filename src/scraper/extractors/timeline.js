/**
 * Timeline extractor - canonical `post` records from a rendered feed.
 *
 * Each `role="article"` becomes one record with:
 *   - `id`        permalink story id (`/posts/<id>`, `story_fbid=<id>`, `/permalink/<id>`, or the
 *                 `data-ft` `top_level_post_id`/`mf_story_key`),
 *   - `data.text` the post body (`data-ad-preview="message"`, then the longest `dir="auto"` block
 *                 outside the header/permalink chrome),
 *   - `data.timestamp` from `abbr[data-utime]`, `time[datetime]`, then an `aria-label` that reads
 *                 like a date/relative time (returned verbatim when it is not machine-parseable),
 *   - `data.reactions`/`comments`/`shares` from "N reactions"-style aria-labels or rendered text,
 *   - `data.mediaUrls` (photos/videos from the post body, author avatars excluded),
 *   - `data.authorId`/`authorName`, and `url` as the permalink.
 *
 * `parentId` can be supplied for a feed that belongs to an entity (a group), so the record links
 * back to its owner; otherwise it is left `null` rather than guessed.
 *
 * @example
 * import { extract } from './extractors/timeline.js';
 * const posts = await extract(page, { target: 'target-zuck', profileId: 'acct-1' });
 */
import { runExtractor } from './dom-runtime.js';
import { assertPage, attachMeta, resolveContext, toCanonicalRecords } from './shared.js';

/** Extractor name (used in extraction metadata). */
export const EXTRACTOR_NAME = 'timeline';

/** Canonical C5 record type this extractor produces. */
export const CANONICAL_TYPE = 'post';

/**
 * Extract the timeline posts and keep the extraction metadata separate from the records.
 *
 * @param {import('playwright').Page} page
 * @param {{ target?: (string|{id?: string, name?: string}|null), profileId?: (string|number|null), baseUrl?: string, now?: (Date|Function), max?: number, includeExtra?: boolean, parentId?: string|null }} [options]
 * @returns {Promise<{ records: Array<Record<string, unknown>>, meta: Record<string, unknown> }>}
 */
export async function extractWithMeta(page, options = {}) {
  const caller = 'timeline.extract';
  assertPage(page, caller);
  const opts = options ?? {};
  if (typeof opts !== 'object' || Array.isArray(opts)) throw new TypeError(`${caller}: options must be an object`);
  const ctx = resolveContext(opts, { caller });
  const parentId = typeof opts.parentId === 'string' && opts.parentId.trim() !== '' ? opts.parentId.trim() : '';
  const { items, meta } = await runExtractor(page, 'timeline', {
    baseUrl: ctx.baseUrl,
    max: ctx.max,
    parentId,
  });
  const records = toCanonicalRecords(items, CANONICAL_TYPE, ctx);
  return {
    records,
    meta: { ...meta, extractor: EXTRACTOR_NAME, records: records.length, parentId: parentId || null },
  };
}

/**
 * Extract the canonical post records rendered in the current feed.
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

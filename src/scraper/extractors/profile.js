/**
 * Profile extractor - one canonical `profile` record from a rendered profile page.
 *
 * Captured fields: display name, numeric (or vanity) id, username, canonical url, intro/bio,
 * follower/friend counts, photo count, avatar (`thumbnailUrl`), cover + photo URLs (`mediaUrls`)
 * and the verified badge. Everything is read through ordered fallbacks; a field the page does not
 * expose stays `null` rather than being invented.
 *
 * Pagination/login-wall signals land on the returned array's non-enumerable `meta` property and on
 * the `{records, meta}` result of {@link extractWithMeta} so the scraper engine can checkpoint and
 * the daemon can react without a second page read.
 *
 * @example
 * import { extract as extractProfile } from './extractors/profile.js';
 * const records = await extractProfile(page, { target: 'profile-zuck', profileId: 'acct-1' });
 * const record = records[0]; // canonical C5: schemaVersion 1, type 'profile', source 'dom'
 */
import { runExtractor } from './dom-runtime.js';
import { assertPage, attachMeta, resolveContext, toCanonicalRecords } from './shared.js';

/** Extractor name, identical to its canonical record type. */
export const EXTRACTOR_NAME = 'profile';

/**
 * Extract the profile entity and keep the extraction metadata separate from the records.
 *
 * @param {import('playwright').Page} page
 * @param {{ target?: (string|{id?: string, name?: string}|null), profileId?: (string|number|null), baseUrl?: string, now?: (Date|Function), max?: number, includeExtra?: boolean }} [options]
 * @returns {Promise<{ records: Array<Record<string, unknown>>, meta: Record<string, unknown> }>}
 */
export async function extractWithMeta(page, options = {}) {
  const caller = 'profile.extract';
  assertPage(page, caller);
  const ctx = resolveContext(options, { caller });
  const { items, meta } = await runExtractor(page, 'profile', { baseUrl: ctx.baseUrl, max: ctx.max });
  const records = toCanonicalRecords(items, EXTRACTOR_NAME, ctx);
  return {
    records,
    meta: { ...meta, extractor: EXTRACTOR_NAME, records: records.length },
  };
}

/**
 * Extract the canonical profile records (zero or one).
 *
 * The array is empty when the page is not a profile page or carries no usable identifier, which
 * lets the engine run every extractor against every target without branching.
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

/**
 * Shared helpers for the DOM extractors (task `extractors-dom`).
 *
 * The extractors produce **canonical C5 records** through
 * {@link https://github.com/../graphql/normalize.js normalizeEntity}; nothing here forges a record
 * shape of its own. That keeps the CSV column set, the checkpoint dedupe key and the JSONL writer
 * contract identical no matter whether a record came from the network layer or from the DOM.
 *
 * Provenance: every record these helpers produce is stamped `source: 'dom'`. The `'dom+graphql'`
 * value is produced only by the merger in `merge.js`, once a GraphQL record for the same
 * `(type, id)` has been absorbed.
 */
import { isPlainDataObject, normalizeEntity } from '../graphql/index.js';

/** Provenance of a record extracted from page markup. */
export const DOM_SOURCE = 'dom';

/** Extractors that may be driven through `useExtractors`. */
export const EXTRACTOR_NAMES = Object.freeze(['profile', 'friends', 'timeline', 'group', 'page']);

/**
 * Coerce a target/profile identifier to a bounded string, or null.
 * @param {unknown} value
 * @returns {string|null}
 */
function toIdString(value) {
  if (typeof value === 'string') {
    const text = value.trim();
    return text === '' ? null : text;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'bigint') return String(value);
  return null;
}

/**
 * Normalise the `{target, profileId, ...}` option bag the extractors accept.
 *
 * `target` may be the configured target id string or the whole target object (`{id, url, ...}`),
 * because the scraper engine threads the config object through. `profileId` is the logged-in
 * account name/id recorded on every record for provenance.
 *
 * @param {Record<string, unknown>} [options]
 * @param {{ caller?: string }} [meta]
 * @returns {{ target: string|null, profileId: string|null, baseUrl: string|null, now: (Date|Function|undefined), max: number|null, includeExtra: boolean, kind: string|null }}
 */
export function resolveContext(options = {}, { caller = 'extractor' } = {}) {
  const opts = options ?? {};
  if (typeof opts !== 'object' || Array.isArray(opts)) {
    throw new TypeError(`${caller}: options must be an object`);
  }
  const target = opts.target ?? null;
  let targetId = null;
  if (typeof target === 'string' || typeof target === 'number') {
    targetId = toIdString(target);
  } else if (target && typeof target === 'object') {
    targetId = toIdString(target.id);
    if (targetId === null) targetId = toIdString(target.name);
  }

  const profileId = toIdString(opts.profileId);
  const baseUrl = typeof opts.baseUrl === 'string' && opts.baseUrl.trim() !== '' ? opts.baseUrl.trim() : null;

  const now = opts.now;
  if (now !== undefined && now !== null && !(now instanceof Date) && typeof now !== 'function') {
    throw new TypeError(`${caller}: options.now must be a Date or a function returning one`);
  }

  const max = Number.isInteger(opts.max) && opts.max > 0 ? opts.max : null;
  const includeExtra = opts.includeExtra === true;
  const kind = typeof opts.kind === 'string' && opts.kind.trim() !== '' ? opts.kind.trim().toLowerCase() : null;

  return { target: targetId, profileId, baseUrl, now: now ?? undefined, max, includeExtra, kind };
}

/**
 * Assert that a real Playwright page was handed to an extractor.
 * @param {unknown} page
 * @param {string} caller
 * @returns {void}
 */
export function assertPage(page, caller) {
  if (!page || typeof page !== 'object' || typeof page.evaluate !== 'function') {
    throw new TypeError(`${caller}: a Playwright Page is required (got ${describe(page)})`);
  }
}

function describe(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/**
 * Build the canonical record for one raw DOM entity.
 *
 * Returns null when the entity carries no usable id - the caller may stream every candidate
 * through without branching, exactly like `normalizeEntity` itself.
 *
 * @param {Record<string, unknown>} raw entity assembled by the browser-side kernel
 * @param {string} type one of the canonical C5 types
 * @param {{ target: string|null, profileId: string|null, baseUrl: string|null, now?: (Date|Function), includeExtra: boolean }} ctx
 * @param {{ parentId?: string|null }} [extra]
 * @returns {Record<string, unknown>|null}
 */
export function toCanonicalRecord(raw, type, ctx, extra = {}) {
  if (!isPlainDataObject(raw)) return null;
  const entity = isPlainDataObject(extra) && typeof extra.parentId === 'string' && extra.parentId !== '' && !raw.parentId
    ? { ...raw, parentId: extra.parentId }
    : raw;
  /** @type {Record<string, unknown>} */
  const options = { type, source: DOM_SOURCE };
  if (ctx && ctx.profileId) options.profileId = ctx.profileId;
  if (ctx && ctx.target) options.target = ctx.target;
  if (ctx && ctx.baseUrl) options.baseUrl = ctx.baseUrl;
  if (ctx && ctx.now !== undefined) options.now = ctx.now;
  if (ctx && ctx.includeExtra === true) options.includeExtra = true;
  return normalizeEntity(entity, options);
}

/**
 * Normalise a list of raw DOM entities, dropping the ones without a usable id.
 * @param {Array<Record<string, unknown>>} items
 * @param {string} type
 * @param {object} ctx
 * @returns {Array<Record<string, unknown>>}
 */
export function toCanonicalRecords(items, type, ctx) {
  if (!Array.isArray(items)) throw new TypeError('toCanonicalRecords: expected an array of entities');
  const out = [];
  for (const item of items) {
    const record = toCanonicalRecord(item, type, ctx);
    if (record !== null) out.push(record);
  }
  return out;
}

/**
 * Attach the extraction metadata (pagination cursor, login-wall hint, ...) to the record array.
 *
 * The property is non-enumerable so `JSON.stringify(records)` keeps emitting a clean C5 record
 * array. An array is still an array: existing callers that only spread or iterate are unaffected.
 *
 * @template T
 * @param {T[]} records
 * @param {Record<string, unknown>} meta
 * @returns {T[]}
 */
export function attachMeta(records, meta) {
  if (!Array.isArray(records)) throw new TypeError('attachMeta: expected an array of records');
  Object.defineProperty(records, 'meta', {
    value: isPlainDataObject(meta) ? meta : {},
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return records;
}

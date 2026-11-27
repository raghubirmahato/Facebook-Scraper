/**
 * Group/page extractor - canonical `group` or `page` record plus that entity's feed as `post`
 * records.
 *
 * The kind is resolved from the page itself (`/groups/<id>` and `meta[fb:group_id]` mean group;
 * `/pages/<name>/<id>`, a numeric profile path and `meta[fb:page_id]` mean page) so a single call
 * works for both surfaces. `options.kind` (`'group'|'page'|'auto'`) forces it when a target is
 * known to be one or the other, which matters because a vanity group URL can look like a page.
 *
 * The entity record carries name, id, url, description, member/follower count, category and cover.
 * Each feed post is normalised with `parentId` = the group/page id, which is what lets the engine
 * reconstruct the hierarchy from flat JSONL.
 *
 * Groups and pages are optional targets in the mission, so a page that exposes neither an id nor a
 * feed simply yields no records instead of failing the run.
 *
 * @example
 * import { extract } from './extractors/group-page.js';
 * const [group, ...posts] = await extract(page, { target: 'target-group-1', profileId: 'acct-1' });
 */
import { runExtractor } from './dom-runtime.js';
import { assertPage, attachMeta, resolveContext, toCanonicalRecord } from './shared.js';

/** Extractor name (also the record type for the entity when the mode is `auto`). */
export const EXTRACTOR_NAME = 'group-page';

/** Kinds accepted by `options.kind`. */
export const KINDS = Object.freeze(['auto', 'group', 'page']);

function resolveKind(kind) {
  if (kind === null || kind === undefined) return 'auto';
  if (typeof kind !== 'string') throw new TypeError(`group-page.extract: options.kind must be one of ${KINDS.join(', ')}`);
  const normalised = kind.trim().toLowerCase();
  if (!KINDS.includes(normalised)) {
    throw new TypeError(`group-page.extract: options.kind must be one of ${KINDS.join(', ')} (got "${kind}")`);
  }
  return normalised;
}

/**
 * Extract the group/page record and its feed.
 *
 * @param {import('playwright').Page} page
 * @param {{ target?: (string|{id?: string, name?: string}|null), profileId?: (string|number|null), baseUrl?: string, now?: (Date|Function), max?: number, includeExtra?: boolean, kind?: 'auto'|'group'|'page' }} [options]
 * @returns {Promise<{ records: Array<Record<string, unknown>>, meta: Record<string, unknown> }>}
 */
export async function extractWithMeta(page, options = {}) {
  const caller = 'group-page.extract';
  assertPage(page, caller);
  const opts = options ?? {};
  if (typeof opts !== 'object' || Array.isArray(opts)) throw new TypeError(`${caller}: options must be an object`);
  const ctx = resolveContext(opts, { caller });
  const kind = resolveKind(ctx.kind);
  const { items, posts, meta } = await runExtractor(page, kind, { baseUrl: ctx.baseUrl, max: ctx.max });

  const resolvedKind = meta.kind === 'page' ? 'page' : 'group';
  const records = [];

  const entityRaw = items.find((item) => item && typeof item.id === 'string' && item.id !== '') ?? null;
  const entityRecord = entityRaw ? toCanonicalRecord(entityRaw, resolvedKind, ctx) : null;
  if (entityRecord) records.push(entityRecord);

  const parentId = entityRecord ? entityRecord.id : typeof meta.entityId === 'string' ? meta.entityId : null;
  let postCount = 0;
  for (const raw of posts) {
    const record = toCanonicalRecord(raw, 'post', ctx, { parentId });
    if (record === null) continue;
    records.push(record);
    postCount += 1;
  }

  return {
    records,
    meta: {
      ...meta,
      extractor: EXTRACTOR_NAME,
      kind: resolvedKind,
      entityId: parentId,
      records: records.length,
      posts: postCount,
    },
  };
}

/**
 * Extract the canonical group/page record followed by its posts.
 *
 * @param {import('playwright').Page} page
 * @param {object} [options] see {@link extractWithMeta}
 * @returns {Promise<Array<Record<string, unknown>>>}
 */
export async function extract(page, options = {}) {
  const { records, meta } = await extractWithMeta(page, options);
  return attachMeta(records, meta);
}

/** Force `kind: 'group'` (a convenience for a target declared as a group). */
export function extractGroup(page, options = {}) {
  return extract(page, { ...(options ?? {}), kind: 'group' });
}

/** Force `kind: 'page'` (a convenience for a target declared as a page). */
export function extractPage(page, options = {}) {
  return extract(page, { ...(options ?? {}), kind: 'page' });
}

export default extract;

/**
 * DOM extractors - public surface (task `extractors-dom`).
 *
 * Four extractors turn rendered Facebook markup into canonical C5 records
 * (`schemaVersion: 1`, `type: 'profile'|'friend'|'post'|'group'|'page'`, `source: 'dom'`):
 *
 * | file | records | extras |
 * |---|---|---|
 * | `profile.js` | one `profile` | name, id, username, bio, follower/friend/photo counts, avatar, cover + photos |
 * | `friends.js` | `friend[]` | `meta.nextUrl` / `meta.hasMore` / `meta.cursor` pagination hooks |
 * | `timeline.js` | `post[]` | text, timestamp, reactions, comments, shares, media URLs, permalink |
 * | `group-page.js` | one `group` **or** `page` + its `post[]` | member count, category, description, cover |
 *
 * Every extractor has the same call shape:
 * ```js
 * const records = await extract(page, { target, profileId });   // canonical records, no dedupe
 * const { records, meta } = await extractWithMeta(page, {...});  // + pagination/login-wall signals
 * ```
 * They are deliberately read-only and dedupe-free: the engine owns output and checkpoints, and
 * {@link useExtractors} owns the DOM/GraphQL merge.
 *
 * Integration glue
 * ----------------
 * {@link useExtractors} is the one object the scraper engine talks to:
 * ```js
 * import { useExtractors } from './extractors/index.js';
 * import { attachGraphqlInterceptor } from './graphql/index.js';
 *
 * const interceptor = attachGraphqlInterceptor(page, { onRecord: (record) => glue.ingest(record) });
 * const glue = useExtractors({ page, target, profileId, onRecord: (record) => output.write(record) });
 * await glue.runAll();          // profile + friends + timeline (+ group/page feed when present)
 * await glue.flush();           // drains the interceptor, emits one merged record per (type, id)
 * ```
 * Merge semantics are documented in `merge.js`: **DOM fields win only when they are non-empty**,
 * GraphQL fills the gaps, `mediaUrls` are unioned, and the merged record's `source` becomes
 * `'dom+graphql'`. One record per `(type, id)` reaches `onRecord`.
 *
 * @module scraper/extractors
 */
import { extract as extractProfile } from './profile.js';
import { extract as extractFriends } from './friends.js';
import { extract as extractTimeline } from './timeline.js';
import { extract as extractGroupPage, extractGroup, extractPage } from './group-page.js';
import { RecordMerger, mergeRecords } from './merge.js';
import { recordKey } from '../graphql/index.js';
import { EXTRACTOR_NAMES } from './shared.js';

export { extract as extractProfile, extractWithMeta as extractProfileWithMeta } from './profile.js';
export { extract as extractFriends, extractWithMeta as extractFriendsWithMeta } from './friends.js';
export { extract as extractTimeline, extractWithMeta as extractTimelineWithMeta } from './timeline.js';
export {
  EXTRACTOR_NAME as GROUP_PAGE_EXTRACTOR_NAME,
  KINDS as GROUP_PAGE_KINDS,
  extract as extractGroupPage,
  extractGroup,
  extractPage,
  extractWithMeta as extractGroupPageWithMeta,
} from './group-page.js';
export { RecordMerger, mergeRecords } from './merge.js';
export {
  DOM_SOURCE,
  EXTRACTOR_NAMES,
  assertPage,
  attachMeta,
  resolveContext,
  toCanonicalRecord,
  toCanonicalRecords,
} from './shared.js';
export { DEFAULT_MAX_ITEMS, EXTRACTOR_MODES, runExtractor } from './dom-runtime.js';

/** Extractor names accepted by {@link useExtractors#run} and {@link extractTarget}. */
export const EXTRACTOR_MAP = Object.freeze({
  profile: extractProfile,
  friends: extractFriends,
  timeline: extractTimeline,
  'group-page': extractGroupPage,
  group: extractGroup,
  page: extractPage,
});

/** Provenance value a merged DOM + GraphQL record carries. */
export const MERGED_SOURCE = 'dom+graphql';

/**
 * Run one named extractor against a page.
 *
 * @param {'profile'|'friends'|'timeline'|'group-page'|'group'|'page'} name
 * @param {import('playwright').Page} page
 * @param {object} [options]
 * @returns {Promise<Array<Record<string, unknown>>>}
 */
export async function extractTarget(name, page, options = {}) {
  if (typeof name !== 'string' || !Object.hasOwn(EXTRACTOR_MAP, name)) {
    throw new TypeError(
      `extractTarget: name must be one of ${Object.keys(EXTRACTOR_MAP).join(', ')} (got ${String(name)})`,
    );
  }
  return EXTRACTOR_MAP[name](page, options);
}

/**
 * Create the DOM/GraphQL integration glue.
 *
 * @param {{
 *   page?: import('playwright').Page|null,
 *   target?: (string|{id?: string, name?: string}|null),
 *   profileId?: (string|number|null),
 *   baseUrl?: string,
 *   now?: (Date|Function),
 *   max?: number,
 *   kind?: ('auto'|'group'|'page'),
 *   includeExtra?: boolean,
 *   onRecord?: ((record: Record<string, unknown>, meta: { key: string, revised: boolean }) => (void|Promise<void>))|null,
 *   onMerge?: ((record: object, previous: object, key: string) => void)|null,
 *   logger?: {warn?: Function, debug?: Function}|null,
 *   emit?: ('buffer'|'stream'),
 *   graphql?: ({flush?: Function, records?: Function}|Record<string, unknown>[]|null),
 * }} [options]
 */
export function useExtractors(options = {}) {
  const opts = options ?? {};
  if (typeof opts !== 'object' || Array.isArray(opts)) throw new TypeError('useExtractors: options must be an object');

  const page = opts.page ?? null;
  if (page !== null && (typeof page !== 'object' || typeof page.evaluate !== 'function')) {
    throw new TypeError('useExtractors: options.page must be a Playwright Page');
  }
  const onRecord = opts.onRecord ?? null;
  if (onRecord !== null && typeof onRecord !== 'function') {
    throw new TypeError('useExtractors: options.onRecord must be a function');
  }
  const emitMode = opts.emit === undefined || opts.emit === 'buffer' ? 'buffer' : opts.emit === 'stream' ? 'stream' : null;
  if (emitMode === null) throw new TypeError('useExtractors: options.emit must be "buffer" or "stream"');
  const logger = opts.logger ?? null;

  let graphqlSource = opts.graphql ?? null;
  const baseOptions = {
    target: opts.target ?? null,
    profileId: opts.profileId ?? null,
    baseUrl: typeof opts.baseUrl === 'string' ? opts.baseUrl : null,
    now: opts.now,
    max: opts.max,
    kind: opts.kind,
    includeExtra: opts.includeExtra === true,
  };

  const merger = new RecordMerger({ onMerge: typeof opts.onMerge === 'function' ? opts.onMerge : null });
  const emittedKeys = new Set();
  /** @type {Array<{ stage: string, error: unknown }>} */
  const errors = [];
  const stats = {
    runs: 0,
    records: 0,
    emitted: 0,
    revised: 0,
    skipped: 0,
    errors: 0,
    byExtractor: {},
  };

  // Emission is serialised through one promise chain so an async `onRecord` sees records in order
  // and cannot interleave two revisions of the same key.
  let chain = Promise.resolve();

  function warn(message, detail) {
    if (logger && typeof logger.warn === 'function') {
      try {
        logger.warn(message, detail);
      } catch {
        /* a logger must never break extraction */
      }
    }
  }

  async function deliver(record, meta) {
    if (!onRecord) return;
    stats.emitted += 1;
    try {
      await onRecord(record, meta);
    } catch (error) {
      stats.errors += 1;
      errors.push({ stage: 'onRecord', error });
    }
  }

  function queueDeliver(record, meta) {
    chain = chain.then(() => deliver(record, meta)).catch(() => {});
  }

  function countExtractor(name, records, failed) {
    const entry = stats.byExtractor[name] ?? { runs: 0, records: 0, errors: 0 };
    entry.runs += 1;
    entry.records += records;
    if (failed) entry.errors += 1;
    stats.byExtractor[name] = entry;
  }

  /**
   * Ingest one canonical record (normally from the GraphQL interceptor).
   * @param {Record<string, unknown>} record
   * @returns {{ key: string, record: Record<string, unknown>, isNew: boolean, changed: boolean }|null}
   */
  function ingest(record) {
    const added = merger.add(record);
    if (added === null) {
      stats.skipped += 1;
      return null;
    }
    stats.records = merger.size;
    if (emitMode === 'stream') {
      if (added.isNew) {
        emittedKeys.add(added.key);
        queueDeliver(added.record, { key: added.key, revised: false });
      } else if (added.changed && emittedKeys.has(added.key)) {
        stats.revised += 1;
        queueDeliver(added.record, { key: added.key, revised: true });
      }
    }
    return added;
  }

  /**
   * Run one extractor and feed its records into the merge.
   * @param {keyof EXTRACTOR_MAP} name
   * @param {object} [runOptions]
   */
  async function run(name, runOptions = {}) {
    if (typeof name !== 'string' || !Object.hasOwn(EXTRACTOR_MAP, name)) {
      throw new TypeError(`useExtractors.run: unknown extractor "${String(name)}" (expected ${Object.keys(EXTRACTOR_MAP).join(', ')})`);
    }
    if (!page) throw new TypeError('useExtractors.run: options.page is required to run an extractor');
    const overrides = runOptions ?? {};
    if (typeof overrides !== 'object' || Array.isArray(overrides)) {
      throw new TypeError('useExtractors.run: runOptions must be an object');
    }
    const passed = {};
    for (const [key, value] of Object.entries(baseOptions)) if (value !== undefined && value !== null) passed[key] = value;
    for (const [key, value] of Object.entries(overrides)) if (value !== undefined) passed[key] = value;

    stats.runs += 1;
    try {
      const records = await EXTRACTOR_MAP[name](page, passed);
      for (const record of records) ingest(record);
      countExtractor(name, records.length, false);
      return { name, records, meta: records.meta ?? {} };
    } catch (error) {
      stats.errors += 1;
      errors.push({ stage: name, error });
      countExtractor(name, 0, true);
      warn('DOM extractor failed', {
        extractor: name,
        message: error && error.message ? error.message : String(error),
      });
      return { name, records: [], meta: {}, error };
    }
  }

  /**
   * Run the default extractor set. `group-page` runs too, so a group or page target is harvested by
   * the same call; on a profile page it yields no records.
   * @param {{ extractors?: string[], includeGroup?: boolean }} [runOptions]
   */
  async function runAll(runOptions = {}) {
    const overrides = runOptions ?? {};
    if (typeof overrides !== 'object' || Array.isArray(overrides)) {
      throw new TypeError('useExtractors.runAll: runOptions must be an object');
    }
    const names = Array.isArray(overrides.extractors) ? overrides.extractors : ['profile', 'friends', 'timeline'];
    const results = [];
    for (const name of names) results.push(await run(name, overrides));
    if (overrides.includeGroup !== false) results.push(await run('group-page', overrides));
    return { results, records: merger.records() };
  }

  /**
   * Attach (or replace) the GraphQL interceptor whose records are drained on {@link flush}.
   * @param {{flush?: Function, records?: Function}|Record<string, unknown>[]|null} source
   */
  function attachGraphql(source) {
    if (source !== null && source !== undefined && !Array.isArray(source) && typeof source !== 'object') {
      throw new TypeError('useExtractors.attachGraphql: expected an interceptor object or an array of records');
    }
    graphqlSource = source ?? null;
  }

  /**
   * Drain the GraphQL interceptor (when one is attached) and deliver every merged record once.
   * This is the checkpoint barrier: after it resolves, `records()` is final for the current page.
   * @returns {Promise<Array<Record<string, unknown>>>}
   */
  async function flush() {
    if (graphqlSource) {
      try {
        if (typeof graphqlSource.flush === 'function') await graphqlSource.flush();
        const list = Array.isArray(graphqlSource)
          ? graphqlSource
          : typeof graphqlSource.records === 'function'
            ? graphqlSource.records()
            : [];
        for (const record of list) ingest(record);
      } catch (error) {
        stats.errors += 1;
        errors.push({ stage: 'graphql', error });
        warn('GraphQL drain failed', { message: error && error.message ? error.message : String(error) });
      }
    }
    if (emitMode === 'buffer') {
      for (const record of merger.records()) {
        const key = recordKey(record);
        if (key === null || emittedKeys.has(key)) continue;
        emittedKeys.add(key);
        await deliver(record, { key, revised: false });
      }
    }
    await chain;
    return merger.records();
  }

  /** Merged records so far, in first-seen order. */
  function records() {
    return merger.records();
  }

  /** Drop every buffered record (a new target starts clean). Counters are kept for the run report. */
  function clear() {
    merger.clear();
    emittedKeys.clear();
    stats.records = 0;
  }

  return {
    run,
    runAll,
    ingest,
    ingestGraphql: ingest,
    attachGraphql,
    flush,
    records,
    clear,
    stats,
    errors,
    merger,
    emitMode,
    extractorNames: EXTRACTOR_NAMES,
  };
}

export default useExtractors;

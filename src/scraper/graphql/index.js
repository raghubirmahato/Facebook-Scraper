/**
 * GraphQL intelligence layer - public surface (task `graphql-intel`).
 *
 * Three composable stages, all pure except the interceptor:
 *
 *   1. {@link attachGraphqlInterceptor} - listens for `/api/graphql/` responses on a Playwright
 *      `Page` or `BrowserContext`, parses them defensively, and streams canonical records.
 *   2. {@link walkEntities} - iterative, cycle-safe discovery of entity objects in any JSON tree.
 *   3. {@link normalizeEntity} - maps a discovered entity to the canonical C5 record
 *      (`type: 'profile'|'friend'|'post'|'comment'|'photo'|'group'|'page'|'unknown'`), plus
 *      {@link dedupeEntities} / {@link createDeduper} for `(type, id)` merging.
 *
 * Usage with the scraper engine:
 * ```js
 * import { attachGraphqlInterceptor } from '../scraper/graphql/index.js';
 *
 * const interceptor = attachGraphqlInterceptor(page, {
 *   baseUrl: config.baseUrl,
 *   graphqlPathPrefix: config.graphqlPathPrefix,
 *   profileId: profile.name,
 *   target: target.id,
 *   onRecord: async (record) => output.write(record),
 *   logger,
 * });
 * await page.goto(target.url);
 * await interceptor.flush();
 * const records = interceptor.records();  // de-duplicated, canonical
 * interceptor.detach();
 * ```
 *
 * No module here imports Playwright: the interceptor only needs an event emitter with
 * `on('response')` and `off`, which keeps every unit test free of a browser.
 */
export {
  attachGraphqlInterceptor,
  createGraphqlUrlMatcher,
  parseJsonBody,
  DEFAULT_MAX_BODY_BYTES,
} from './interceptor.js';

export {
  walkEntities,
  collectEntities,
  isEntityObject,
  isPlainDataObject,
  normalizeEntityId,
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_NODES,
} from './walker.js';

export {
  CANONICAL_TYPES,
  DATA_FIELDS,
  DEFAULT_BASE_URL,
  RECORD_SOURCES,
  RecordDeduper,
  SCHEMA_VERSION,
  TYPENAME_TYPES,
  classifyTypename,
  collectMediaUrls,
  createDeduper,
  dedupeEntities,
  normalizeEntities,
  normalizeEntity,
  normalizeTimestamp,
  recordKey,
} from './normalize.js';

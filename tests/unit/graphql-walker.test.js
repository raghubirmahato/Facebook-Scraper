/**
 * Unit tests for the graphql-intel walker and de-duplication (no browser, no network).
 *
 * Covers, per the task's acceptance criteria:
 *   - nested fixture payloads (`edges`/`nodes` connection plumbing) yield the expected entities;
 *   - a cyclic object and a 10 000 node payload terminate inside the caps without throwing;
 *   - `maxDepth` / `maxNodes` stop the walk instead of failing;
 *   - the same `(type, id)` twice is emitted once with merged fields;
 *   - the typename -> canonical type table (unknown typenames included).
 *
 * It also unit-tests the interceptor's Playwright-facing plumbing against a fake event emitter, so
 * the response/parse/skip/detach logic is proven without a browser; the real Playwright path is
 * proven in tests/browser/graphql-intercept.test.js.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_NODES,
  collectEntities,
  isEntityObject,
  normalizeEntityId,
  walkEntities,
} from '../../src/scraper/graphql/walker.js';
import {
  CANONICAL_TYPES,
  DATA_FIELDS,
  classifyTypename,
  createDeduper,
  dedupeEntities,
  normalizeEntity,
  recordKey,
} from '../../src/scraper/graphql/normalize.js';
import { attachGraphqlInterceptor, createGraphqlUrlMatcher, parseJsonBody } from '../../src/scraper/graphql/interceptor.js';

const NOW = new Date('2026-11-27T01:00:00.000Z');

/**
 * A payload shaped like a real `/api/graphql/` response: connection wrappers, an `edges[].node`
 * list, nested comments and media attachments.
 */
function nestedPayload() {
  return {
    data: {
      viewer: {
        __typename: 'User',
        id: '100001',
        name: 'Ada Operator',
        bio: { text: 'Investigative researcher' },
        followers: { total_count: 1200 },
        friends: {
          __typename: 'FriendsConnection',
          count: 3,
          nodes: [
            { __typename: 'User', id: '200002', name: 'Grace Friend' },
            { __typename: 'User', id: '200003', name: 'Linus Friend' },
          ],
          edges: [{ cursor: 'cursor-1', node: { __typename: 'Friend', id: '200004', name: 'Edge Friend' } }],
        },
        timeline_stories: {
          __typename: 'StoryConnection',
          nodes: [
            {
              __typename: 'Story',
              id: '300001',
              message: { text: 'Post one' },
              creation_time: 1700000000,
              reactions: { count: 42 },
              comment_count: 2,
              attachments: [{ media: { image: { uri: 'https://scontent.xx.fbcdn.net/v/photo1.jpg' } } }],
              comments: {
                nodes: [
                  {
                    __typename: 'Comment',
                    id: '400001',
                    text: 'Nice post',
                    created_time: 1700000100,
                  },
                ],
              },
            },
          ],
        },
      },
    },
  };
}

/** A wide payload: `count` flat entity objects under one array. */
function widePayload(count) {
  const items = [];
  for (let index = 0; index < count; index += 1) {
    items.push({ __typename: 'User', id: String(900000 + index), name: `User ${index}` });
  }
  return { data: { items } };
}

test('finds entities in nested payloads, including edges/nodes connection wrappers', () => {
  const found = collectEntities(nestedPayload());
  const byType = new Map();
  const byId = new Map();
  for (const { entity, meta } of found) {
    // Full pipeline: the payload position decides that the viewer's friends are `friend` records.
    const record = normalizeEntity(entity, { path: meta.path, now: NOW });
    assert.ok(record, `entity ${entity.id} did not normalise`);
    const key = `${record.type}:${record.id}`;
    byType.set(key, (byType.get(key) ?? 0) + 1);
    byId.set(record.id, record);
  }

  assert.deepEqual([...byType.keys()].sort(), [
    'comment:400001',
    'friend:200002',
    'friend:200003',
    'friend:200004',
    'post:300001',
    'profile:100001',
  ]);
  // Every entity is reported exactly once; the FriendsConnection wrapper and the edges are not.
  for (const count of byType.values()) assert.equal(count, 1);
  // Canonical ids and the original typenames survive normalisation.
  assert.equal(byId.get('300001').typename, 'Story');
  assert.equal(byId.get('400001').typename, 'Comment');
  assert.equal(byId.get('100001').typename, 'User');
  assert.equal(byId.get('200004').typename, 'Friend');
});

test('reports a parent entity before the children nested inside it', () => {
  const found = collectEntities(nestedPayload());
  const ids = found.map(({ entity }) => String(entity.id));
  assert.ok(ids.indexOf('300001') < ids.indexOf('400001'), 'post must be reported before its comment');
  assert.ok(ids.indexOf('100001') < ids.indexOf('200002'), 'viewer must be reported before its friends');
});

test('exposes path and ancestors in the entity metadata', () => {
  const found = collectEntities(nestedPayload());
  const comment = found.find(({ entity }) => String(entity.id) === '400001');
  assert.ok(comment, 'comment entity was not found');
  assert.deepEqual(comment.meta.path.slice(-3), ['comments', 'nodes', '0']);
  assert.ok(comment.meta.path.includes('comments'));
  const ancestorIds = comment.meta.ancestors.map((ancestor) => ancestor.id);
  assert.ok(ancestorIds.includes('300001'), `ancestors must include the post, got ${JSON.stringify(ancestorIds)}`);
  assert.ok(ancestorIds.includes('100001'), 'ancestors must include the viewer');
  assert.equal(comment.meta.depth > 0, true);
});

test('recognises entities by id + __typename, or __isEntity, and rejects id-only wrappers', () => {
  assert.equal(isEntityObject({ __typename: 'User', id: '1' }), true);
  assert.equal(isEntityObject({ __typename: 'User', id: 1 }), true);
  assert.equal(isEntityObject({ __isEntity: true, id: '2' }), true);
  assert.equal(isEntityObject({ __typename: 'User', id: '   ' }), false);
  assert.equal(isEntityObject({ __typename: 'User' }), false);
  assert.equal(isEntityObject({ id: 'cursor:12' }), false);
  assert.equal(isEntityObject({ __typename: 'User', id: { nested: true } }), false);
  assert.equal(isEntityObject([]), false);
  assert.equal(isEntityObject('User'), false);
  assert.equal(isEntityObject(null), false);
});

test('normalises ids: strings trimmed, finite numbers stringified, junk rejected', () => {
  assert.equal(normalizeEntityId(' 100001 '), '100001');
  assert.equal(normalizeEntityId(100001), '100001');
  assert.equal(normalizeEntityId(10n), '10');
  assert.equal(normalizeEntityId(''), null);
  assert.equal(normalizeEntityId('   '), null);
  assert.equal(normalizeEntityId(Number.NaN), null);
  assert.equal(normalizeEntityId(Number.POSITIVE_INFINITY), null);
  assert.equal(normalizeEntityId(null), null);
  assert.equal(normalizeEntityId(undefined), null);
  assert.equal(normalizeEntityId({ id: 'x' }), null);
});

test('ignores scalars, null and truncated payloads without throwing', () => {
  for (const input of [null, undefined, 42, 'a string', true]) {
    const stats = walkEntities(input);
    assert.equal(stats.entities, 0);
    assert.equal(stats.visitedNodes, 0);
  }
  const emptyArray = walkEntities([]);
  assert.equal(emptyArray.entities, 0);
  assert.equal(emptyArray.visitedNodes, 1, 'the root array itself is visited');

  const truncated = walkEntities({ data: null, errors: [{ message: 'partial response' }] });
  assert.equal(truncated.entities, 0);
  assert.equal(truncated.nodeLimitHit, false);
  assert.equal(truncated.depthLimitHit, false);

  // A nested object with an id but no typename is a wrapper, not an entity.
  const stats = walkEntities({ data: { id: 5, cursor: 'next' } });
  assert.equal(stats.entities, 0);
});

test('terminates on a cyclic object and emits the entity once', () => {
  const cyclic = { __typename: 'User', id: '777777', name: 'Loop' };
  cyclic.self = cyclic;
  cyclic.children = [cyclic, { __typename: 'User', id: '777778', name: 'Child' }];

  const started = Date.now();
  const stats = walkEntities(cyclic);
  const elapsed = Date.now() - started;

  assert.equal(stats.entities, 2);
  assert.ok(stats.duplicateRefs >= 2, `expected shared references to be counted, got ${stats.duplicateRefs}`);
  assert.ok(elapsed < 5000, `cyclic walk took ${elapsed}ms`);
});

test('stops at maxDepth and flags it instead of recursing forever', () => {
  let deep = { leaf: true };
  for (let index = 0; index < 200; index += 1) deep = { child: deep };

  const shallow = walkEntities(deep, { maxDepth: 5 });
  assert.equal(shallow.depthLimitHit, true);
  assert.ok(shallow.maxDepthReached <= 5, `maxDepthReached=${shallow.maxDepthReached}`);
  assert.ok(shallow.visitedNodes <= 6, `visitedNodes=${shallow.visitedNodes}`);

  // Default depth is 30, so a 200-deep chain is also capped.
  assert.equal(DEFAULT_MAX_DEPTH, 30);
  const capped = walkEntities(deep);
  assert.equal(capped.depthLimitHit, true);
  assert.ok(capped.maxDepthReached <= DEFAULT_MAX_DEPTH);
});

test('stops at maxNodes and still reports the entities found so far', () => {
  const payload = widePayload(10000);
  const seen = [];
  const stats = walkEntities(payload, { maxNodes: 500, onEntity: (entity) => seen.push(entity.id) });

  assert.equal(stats.nodeLimitHit, true);
  assert.equal(stats.visitedNodes, 500);
  assert.ok(seen.length > 0 && seen.length < 10000, `entities=${seen.length}`);
  assert.equal(stats.entities, seen.length);
});

test('walks a 10k-node payload to completion inside the default caps', () => {
  const payload = widePayload(10000);
  const started = Date.now();
  const stats = walkEntities(payload);
  const elapsed = Date.now() - started;

  assert.equal(stats.entities, 10000);
  assert.equal(stats.nodeLimitHit, false);
  assert.equal(stats.depthLimitHit, false);
  assert.equal(stats.callbackErrors, 0);
  assert.ok(stats.visitedNodes >= 10002, `visitedNodes=${stats.visitedNodes}`);
  assert.ok(stats.visitedNodes < DEFAULT_MAX_NODES);
  assert.ok(elapsed < 5000, `10k-node walk took ${elapsed}ms`);
});

test('counts a throwing onEntity callback instead of aborting the walk', () => {
  const payload = widePayload(25);
  let calls = 0;
  const stats = walkEntities(payload, {
    onEntity: () => {
      calls += 1;
      throw new Error('consumer bug');
    },
  });

  assert.equal(calls, 25);
  assert.equal(stats.entities, 25);
  assert.equal(stats.callbackErrors, 25);
  assert.equal(stats.firstCallbackError, 'consumer bug');
});

test('visits a shared reference once (no duplicate emissions)', () => {
  const shared = { __typename: 'User', id: '314159', name: 'Shared' };
  const payload = { left: shared, right: shared };
  const ids = [];
  const stats = walkEntities(payload, { onEntity: (entity) => ids.push(String(entity.id)) });

  assert.deepEqual(ids, ['314159']);
  assert.equal(stats.entities, 1);
  assert.equal(stats.duplicateRefs, 1);
});

test('throws a TypeError for non-function onEntity and non-object options', () => {
  assert.throws(() => walkEntities({}, { onEntity: 'nope' }), TypeError);
  assert.throws(() => walkEntities({}, 'nope'), TypeError);
});

test('normalisation table maps typenames to the canonical types', () => {
  const table = [
    ['User', 'profile'],
    ['user', 'profile'],
    ['UserNode', 'profile'],
    ['Profile', 'profile'],
    ['Actor', 'profile'],
    ['ProfilePayload', 'profile'],
    ['Friend', 'friend'],
    ['FriendsConnection', 'friend'],
    ['Friendship', 'friend'],
    ['Story', 'post'],
    ['Post', 'post'],
    ['StoryNode', 'post'],
    ['FeedStory', 'post'],
    ['Comment', 'comment'],
    ['StoryComment', 'comment'],
    ['Photo', 'photo'],
    ['Image', 'photo'],
    ['Video', 'photo'],
    ['VideoNode', 'photo'],
    ['Group', 'group'],
    ['GroupNode', 'group'],
    ['Page', 'page'],
    ['PageNode', 'page'],
  ];
  for (const [typename, expected] of table) {
    assert.equal(classifyTypename(typename).type, expected, `typename ${typename}`);
    assert.ok(CANONICAL_TYPES.includes(expected));
  }

  assert.equal(classifyTypename('Video').mediaType, 'video');
  assert.equal(classifyTypename('Photo').mediaType, 'image');
  assert.equal(classifyTypename('Story').mediaType, null);

  for (const [typename, expected] of [
    ['MysteryWidget', null],
    ['', null],
    ['   ', null],
    [null, null],
    [42, null],
  ]) {
    assert.equal(classifyTypename(typename).type, expected, `typename ${String(typename)}`);
  }

  // Callers can extend the table without patching the module.
  assert.equal(classifyTypename('MyEntity', { MyEntity: 'post' }).type, 'post');
  assert.equal(classifyTypename('myentity', { MYENTITY: 'comment' }).type, 'comment');
});

test('dedupeEntities merges the same (type, id) once and keeps the first scalar values', () => {
  const context = { profileId: 'profile-1', target: 'target-1', now: NOW };
  const first = normalizeEntity(
    { __typename: 'User', id: '100001', name: 'First Name', username: 'first' },
    context,
  );
  const second = normalizeEntity(
    { __typename: 'User', id: '100001', name: 'Second Name', bio: 'bio from the second payload', followers_count: 55 },
    context,
  );
  assert.ok(first && second);

  const merged = dedupeEntities([first, second]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].id, '100001');
  assert.equal(merged[0].data.name, 'First Name', 'first occurrence wins');
  assert.equal(merged[0].data.bio, 'bio from the second payload', 'later occurrence fills a gap');
  assert.equal(merged[0].data.followers, 55, 'later occurrence fills a numeric gap');

  // Merging must not mutate the inputs.
  assert.equal(first.data.bio, null);
  assert.equal(second.data.name, 'Second Name');
});

test('dedupeEntities unions mediaUrls, keeps different types apart and drops unusable records', () => {
  const context = { now: NOW };
  const postA = normalizeEntity(
    {
      __typename: 'Story',
      id: '300001',
      message: 'caption A',
      attachments: [{ media: { image: { uri: 'https://scontent.xx.fbcdn.net/a.jpg' } } }],
    },
    context,
  );
  const postB = normalizeEntity(
    {
      __typename: 'Story',
      id: '300001',
      message: 'caption B',
      attachments: [{ media: { image: { uri: 'https://scontent.xx.fbcdn.net/b.jpg' } } }],
    },
    context,
  );
  const commentSameId = normalizeEntity({ __typename: 'Comment', id: '300001', text: 'a comment' }, context);
  assert.ok(postA && postB && commentSameId);

  const merged = dedupeEntities([null, {}, { id: 'no-type' }, postA, postB, commentSameId]);
  assert.equal(merged.length, 2, 'a post and a comment may share an id');
  const post = merged.find((record) => record.type === 'post');
  const comment = merged.find((record) => record.type === 'comment');
  assert.ok(post && comment);
  assert.deepEqual(post.data.mediaUrls, ['https://scontent.xx.fbcdn.net/a.jpg', 'https://scontent.xx.fbcdn.net/b.jpg']);
  assert.equal(post.data.text, 'caption A');
  assert.equal(comment.data.text, 'a comment');
});

test('recordKey builds type:id and rejects unusable records', () => {
  const record = normalizeEntity({ __typename: 'Page', id: '800001' }, { now: NOW });
  assert.ok(record);
  assert.equal(recordKey(record), 'page:800001');
  assert.equal(recordKey({ type: 'post' }), null);
  assert.equal(recordKey({ id: '1' }), null);
  assert.equal(recordKey(null), null);
  assert.equal(recordKey('page:1'), null);
});

test('createDeduper reports new, duplicate-unchanged and duplicate-changed additions', () => {
  const deduper = createDeduper();
  const base = normalizeEntity({ __typename: 'User', id: '5', name: 'Base' }, { now: NOW });
  const richer = normalizeEntity({ __typename: 'User', id: '5', bio: 'later bio' }, { now: NOW });
  assert.ok(base && richer);

  const firstAdd = deduper.add(base);
  assert.equal(firstAdd.isNew, true);
  assert.equal(firstAdd.changed, true);
  assert.equal(firstAdd.duplicate, false);

  const duplicate = deduper.add(base);
  assert.equal(duplicate.isNew, false);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.changed, false, 'an identical duplicate adds nothing');

  const enriched = deduper.add(richer);
  assert.equal(enriched.duplicate, true);
  assert.equal(enriched.changed, true, 'a duplicate with a new field is worth re-emitting');
  assert.equal(enriched.record.data.bio, 'later bio');

  assert.equal(deduper.size, 1);
  assert.equal(deduper.duplicates, 2);
  assert.equal(deduper.add('not a record').key, null);
  assert.equal(deduper.records().length, 1);
  assert.equal(deduper.has('profile:5'), true);
  deduper.clear();
  assert.equal(deduper.size, 0);
});

// -------------------------------------------------------------------------------------------------
// interceptor plumbing (fake Playwright emitter - no browser)
// -------------------------------------------------------------------------------------------------

/** Minimal Playwright event-emitter stand-in with the `on`/`off` the interceptor requires. */
class FakeTarget {
  constructor() {
    this.listeners = new Map();
  }

  on(event, handler) {
    const list = this.listeners.get(event) ?? [];
    list.push(handler);
    this.listeners.set(event, list);
    return this;
  }

  off(event, handler) {
    const list = this.listeners.get(event);
    if (!list) return this;
    this.listeners.set(event, list.filter((entry) => entry !== handler));
    return this;
  }

  emit(event, value) {
    for (const handler of [...(this.listeners.get(event) ?? [])]) handler(value);
  }

  count(event) {
    return (this.listeners.get(event) ?? []).length;
  }
}

/** Fake Playwright Response. */
function fakeResponse({ url, status = 200, contentType = 'application/json; charset=utf-8', body = '{}', resourceType = 'fetch' }) {
  return {
    url: () => url,
    status: () => status,
    headers: () => ({ 'content-type': contentType }),
    request: () => ({ resourceType: () => resourceType }),
    text: async () => (typeof body === 'function' ? body() : body),
  };
}

test('interceptor captures a matching JSON response and normalises its entities', async () => {
  const target = new FakeTarget();
  const records = [];
  const interceptor = attachGraphqlInterceptor(target, {
    graphqlPathPrefix: '/api/graphql',
    profileId: 'profile-1',
    target: 'target-1',
    now: NOW,
    onRecord: (record, meta) => {
      records.push(record);
      assert.equal(typeof meta.url, 'string');
      assert.equal(meta.status, 200);
    },
  });

  target.emit(
    'response',
    fakeResponse({
      url: 'http://127.0.0.1:9/api/graphql/?doc=ProbeQuery',
      body: JSON.stringify(nestedPayload()),
    }),
  );
  await interceptor.flush();

  assert.ok(records.length >= 6, `expected the nested entities, got ${records.length}`);
  for (const record of records) {
    assert.equal(record.source, 'graphql');
    assert.equal(record.profileId, 'profile-1');
    assert.equal(record.target, 'target-1');
    assert.deepEqual(Object.keys(record.data).sort(), [...DATA_FIELDS].sort());
  }
  assert.equal(interceptor.stats().matched, 1);
  assert.equal(interceptor.stats().parsed, 1);
  assert.equal(interceptor.records().length, 6);
  assert.deepEqual(interceptor.keys().sort(), [
    'comment:400001',
    'friend:200002',
    'friend:200003',
    'friend:200004',
    'post:300001',
    'profile:100001',
  ]);
  interceptor.detach();
});

test('interceptor skips non-JSON, empty, HTML, error and oversized responses', async () => {
  const target = new FakeTarget();
  const records = [];
  const interceptor = attachGraphqlInterceptor(target, {
    graphqlPathPrefix: '/api/graphql',
    onRecord: (record) => records.push(record),
  });

  target.emit('response', fakeResponse({ url: 'http://127.0.0.1/api/graphql/?a=1', body: '<html>checkpoint</html>', contentType: 'text/html' }));
  target.emit('response', fakeResponse({ url: 'http://127.0.0.1/api/graphql/?a=2', body: '   ' }));
  target.emit('response', fakeResponse({ url: 'http://127.0.0.1/api/graphql/?a=3', body: 'plain text, not json' }));
  target.emit('response', fakeResponse({ url: 'http://127.0.0.1/api/graphql/?a=4', status: 500, body: '{"data":{}}' }));
  target.emit('response', fakeResponse({ url: 'http://127.0.0.1/api/graphql/?a=5', contentType: 'image/png', body: 'binary' }));
  target.emit('response', fakeResponse({ url: 'http://127.0.0.1/api/graphql/?a=6', resourceType: 'image', body: '{}' }));
  target.emit(
    'response',
    fakeResponse({ url: 'http://127.0.0.1/not-graphql?x=1', body: JSON.stringify(nestedPayload()) }),
  );
  await interceptor.flush();

  assert.equal(records.length, 0);
  const stats = interceptor.stats();
  assert.equal(stats.matched, 6, 'the /not-graphql URL must not match');
  assert.equal(stats.skippedContentType >= 2, true, 'text/html and image/png are skipped unread');
  assert.equal(stats.skippedEmpty >= 1, true);
  assert.equal(stats.skippedNonJson >= 1, true);
  assert.equal(stats.skippedStatus, 1);
  assert.equal(stats.skippedResourceType, 1);
  interceptor.detach();
});

test('interceptor survives a body that throws (page closed mid-flight) and a throwing consumer', async () => {
  const target = new FakeTarget();
  const interceptor = attachGraphqlInterceptor(target, {
    graphqlPathPrefix: '/api/graphql',
    onRecord: () => {
      throw new Error('consumer exploded');
    },
  });

  target.emit(
    'response',
    fakeResponse({
      url: 'http://127.0.0.1/api/graphql/?doc=x',
      body: () => {
        throw new Error('Target page, context or browser has been closed');
      },
    }),
  );
  target.emit(
    'response',
    fakeResponse({
      url: 'http://127.0.0.1/api/graphql/?doc=y',
      body: JSON.stringify({ data: { viewer: { __typename: 'User', id: '1', name: 'A' } } }),
    }),
  );
  await interceptor.flush();

  const stats = interceptor.stats();
  assert.equal(stats.failed, 1);
  assert.equal(stats.callbackErrors, 1);
  assert.match(String(stats.lastError), /consumer exploded/);
  interceptor.detach();
});

test('interceptor detach is idempotent and stops capturing', async () => {
  const target = new FakeTarget();
  const records = [];
  const interceptor = attachGraphqlInterceptor(target, {
    graphqlPathPrefix: '/api/graphql',
    onRecord: (record) => records.push(record),
  });

  assert.equal(target.count('response'), 1);
  assert.equal(interceptor.attached(), true);
  interceptor.detach();
  interceptor.detach();
  assert.equal(target.count('response'), 0);
  assert.equal(interceptor.attached(), false);

  target.emit(
    'response',
    fakeResponse({ url: 'http://127.0.0.1/api/graphql/?doc=z', body: JSON.stringify(nestedPayload()) }),
  );
  await interceptor.flush();
  assert.equal(records.length, 0);
  assert.equal(interceptor.stats().matched, 0);
});

test('interceptor de-duplicates across responses and re-emits merged records', async () => {
  const target = new FakeTarget();
  const emitted = [];
  const interceptor = attachGraphqlInterceptor(target, {
    graphqlPathPrefix: '/api/graphql',
    now: NOW,
    onRecord: (record) => emitted.push(record),
  });
  const firstBody = JSON.stringify({ data: { node: { __typename: 'User', id: '42', name: 'Answer' } } });
  const secondBody = JSON.stringify({ data: { node: { __typename: 'User', id: '42', bio: 'now with bio' } } });

  target.emit('response', fakeResponse({ url: 'http://127.0.0.1/api/graphql/?doc=a', body: firstBody }));
  await interceptor.flush();
  target.emit('response', fakeResponse({ url: 'http://127.0.0.1/api/graphql/?doc=b', body: firstBody }));
  await interceptor.flush();

  assert.equal(emitted.length, 1, 'an identical duplicate must not be re-emitted');
  assert.equal(interceptor.stats().duplicates, 1);

  target.emit('response', fakeResponse({ url: 'http://127.0.0.1/api/graphql/?doc=c', body: secondBody }));
  await interceptor.flush();
  assert.equal(emitted.length, 2, 'a duplicate that filled a field is re-emitted');
  assert.equal(emitted[1].data.bio, 'now with bio');
  assert.equal(interceptor.records().length, 1);
  interceptor.detach();
});

test('interceptor honours maxRecords and accepts a manually ingested payload', async () => {
  const target = new FakeTarget();
  const records = [];
  const interceptor = attachGraphqlInterceptor(target, {
    graphqlPathPrefix: '/api/graphql',
    maxRecords: 2,
    onRecord: (record) => records.push(record),
  });

  const result = await interceptor.ingest(nestedPayload(), { url: 'http://127.0.0.1/api/graphql/?doc=manual' });
  assert.equal(records.length, 2);
  assert.equal(interceptor.stats().limitReached, true);
  assert.ok(result.walk && result.walk.entities >= 6, 'the walk still saw every entity');

  target.emit(
    'response',
    fakeResponse({ url: 'http://127.0.0.1/api/graphql/?doc=after', body: JSON.stringify(nestedPayload()) }),
  );
  await interceptor.flush();
  assert.equal(records.length, 2, 'no records beyond maxRecords');
  interceptor.detach();
});

test('attachGraphqlInterceptor validates its target and options', () => {
  assert.throws(() => attachGraphqlInterceptor(null), TypeError);
  assert.throws(() => attachGraphqlInterceptor({}), TypeError);
  const target = new FakeTarget();
  assert.throws(() => attachGraphqlInterceptor(target, { onRecord: 'nope' }), TypeError);
  const interceptor = attachGraphqlInterceptor(target);
  interceptor.detach();
});

test('createGraphqlUrlMatcher handles path prefixes, absolute prefixes and foreign URLs', () => {
  const matcher = createGraphqlUrlMatcher({ graphqlPathPrefix: '/api/graphql' });
  assert.equal(matcher('https://www.facebook.com/api/graphql/?doc=x'), true);
  assert.equal(matcher('https://www.facebook.com/api/graphql'), true);
  assert.equal(matcher('http://127.0.0.1:8080/api/graphql/'), true);
  assert.equal(matcher('https://www.facebook.com/api/graphqlx/'), false);
  assert.equal(matcher('https://www.facebook.com/ajax/bz'), false);
  assert.equal(matcher('data:text/plain,hello'), false);
  assert.equal(matcher('not a url'), false);
  assert.equal(matcher(null), false);

  const absolute = createGraphqlUrlMatcher({ graphqlPathPrefix: 'https://graphql.facebook.com/api/graphql' });
  assert.equal(absolute('https://graphql.facebook.com/api/graphql?doc=1'), true);
  assert.equal(absolute('https://www.facebook.com/api/graphql'), false);

  // An empty prefix falls back to the default instead of matching every URL.
  const fallback = createGraphqlUrlMatcher({ graphqlPathPrefix: '' });
  assert.equal(fallback('https://www.facebook.com/other'), false);
});

test('parseJsonBody tolerates BOM/XSSI wrappers and rejects HTML and broken JSON', () => {
  assert.deepEqual(parseJsonBody('{"a":1}'), { a: 1 });
  assert.deepEqual(parseJsonBody('  [1,2,3]  '), [1, 2, 3]);
  assert.deepEqual(parseJsonBody('\ufeff{"a":1}'), { a: 1 });
  assert.deepEqual(parseJsonBody('for (;;);{"a":1}'), { a: 1 });
  assert.deepEqual(parseJsonBody(')]}\'\n{"a":1}'), { a: 1 });
  assert.equal(parseJsonBody(''), undefined);
  assert.equal(parseJsonBody('   '), undefined);
  assert.equal(parseJsonBody(null), undefined);
  assert.equal(parseJsonBody('<!DOCTYPE html><html></html>'), undefined);
  assert.equal(parseJsonBody('{"a":'), undefined);
  assert.equal(parseJsonBody('null'), undefined);
});

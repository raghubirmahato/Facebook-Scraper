/**
 * Real-browser tests for the DOM extractors (task `extractors-dom`).
 *
 * The fixtures are served from a **loopback** `node:http` server and every page is a real Chromium
 * page. A context-wide tripwire aborts and records any non-loopback request, so the suite can never
 * reach facebook.com (asserted explicitly at the end). Media URLs inside the fixtures point at
 * fbcdn hosts - they are read from attributes, never fetched, and the tripwire aborts them.
 *
 * Covered here (acceptance criteria):
 *   - profile.html -> exactly one `profile` record with the fixture name, id, bio and counts;
 *   - timeline.html -> 3+ `post` records with text, timestamp, reactions, comments and mediaUrls;
 *   - friends.html -> 3+ `friend` records with id/name/url, plus the pagination hooks;
 *   - group.html -> a `group` record (with its posts linked back by parentId);
 *   - merging a DOM record with a graphql-intel record of the same id -> ONE record,
 *     `source: 'dom+graphql'`, DOM fields winning where non-empty and GraphQL filling the gaps;
 *   - no request was made to facebook.com.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright';

import { extract as extractProfile } from '../../src/scraper/extractors/profile.js';
import { extract as extractFriends } from '../../src/scraper/extractors/friends.js';
import { extract as extractTimeline } from '../../src/scraper/extractors/timeline.js';
import { extract as extractGroupPage, extractGroup } from '../../src/scraper/extractors/group-page.js';
import { RecordMerger, extractTarget, useExtractors } from '../../src/scraper/extractors/index.js';
import { attachGraphqlInterceptor } from '../../src/scraper/graphql/index.js';
import { DATA_FIELDS, normalizeEntity } from '../../src/scraper/graphql/normalize.js';

const FIXTURE_DIR = fileURLToPath(new URL('../../fixtures/dom/', import.meta.url));

/** URL path -> fixture file. The friendly routes are the realistic ones (`/ada.operator`, ...). */
const ROUTES = new Map([
  ['/', 'profile.html'],
  ['/profile.html', 'profile.html'],
  ['/ada.operator', 'profile.html'],
  ['/friends.html', 'friends.html'],
  ['/ada.operator/friends', 'friends.html'],
  ['/timeline.html', 'timeline.html'],
  ['/ada.operator/timeline', 'timeline.html'],
  ['/group.html', 'group.html'],
  ['/groups/123456789', 'group.html'],
]);

/** @type {{ server: http.Server, origin: string, requests: string[], close: () => Promise<void> } | null} */
let fixture = null;
/** @type {import('playwright').Browser | null} */
let browser = null;

/** Every request URL the tripwire saw (loopback and aborted alike). */
const routedRequests = [];
/** Non-loopback URLs, aborted before any bytes leave the machine. */
const externalRequests = [];
/** Paths the fixture server actually served. */
const fixturePaths = [];

function isLoopback(url) {
  let hostname;
  try {
    hostname = new URL(url).hostname;
  } catch {
    return false;
  }
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]';
}

function facebookRequestUrls() {
  return routedRequests.filter((raw) => {
    try {
      const hostname = new URL(raw).hostname.toLowerCase();
      return hostname === 'facebook.com' || hostname.endsWith('.facebook.com');
    } catch {
      return false;
    }
  });
}

async function startFixtureServer() {
  const server = http.createServer(async (request, response) => {
    let pathname = '/';
    try {
      pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    } catch {
      pathname = '/';
    }
    fixturePaths.push(pathname);
    const file = ROUTES.get(pathname);
    if (!file) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      response.end('fixture route not found');
      return;
    }
    try {
      const html = await readFile(path.join(FIXTURE_DIR, file), 'utf8');
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      response.end(html);
    } catch (error) {
      response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      response.end(`fixture read failed: ${error && error.message ? error.message : String(error)}`);
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object', 'fixture server did not bind a TCP port');
  return {
    server,
    origin: `http://127.0.0.1:${address.port}`,
    requests: fixturePaths,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}

before(async () => {
  fixture = await startFixtureServer();
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  if (browser) {
    try {
      await browser.close();
    } catch {
      /* already closed */
    }
    browser = null;
  }
  if (fixture) await fixture.close();
  fixture = null;
});

/**
 * New context + page with the network tripwire installed (no navigation yet).
 */
async function openPage() {
  assert.ok(browser, 'browser must be running');
  const context = await browser.newContext();
  await context.route('**/*', async (route) => {
    const url = route.request().url();
    if (!/^https?:/i.test(url)) {
      await route.continue();
      return;
    }
    routedRequests.push(url);
    if (isLoopback(url)) {
      await route.continue();
      return;
    }
    externalRequests.push(url);
    await route.abort();
  });
  const page = await context.newPage();
  return { context, page };
}

/**
 * Tripwired page navigated to a fixture route.
 * @param {string} pathname
 */
async function openFixturePage(pathname) {
  assert.ok(fixture, 'fixture server must be running');
  const { context, page } = await openPage();
  const response = await page.goto(`${fixture.origin}${pathname}`, { waitUntil: 'domcontentloaded' });
  assert.ok(response, `no HTTP response for ${pathname}`);
  assert.equal(response.status(), 200, `fixture ${pathname} did not answer 200`);
  return { context, page };
}

/** Every canonical `data` field must be present, whatever the entity had. */
function assertCanonicalRecord(record, expectedType) {
  assert.equal(record.schemaVersion, 1);
  assert.equal(record.type, expectedType);
  assert.equal(record.source, 'dom');
  assert.equal(typeof record.id, 'string');
  assert.ok(record.id.length > 0, 'record id must not be empty');
  assert.equal(typeof record.capturedAt, 'string');
  assert.ok(Number.isFinite(Date.parse(record.capturedAt)), 'capturedAt must be a parseable timestamp');
  for (const field of DATA_FIELDS) {
    assert.ok(Object.hasOwn(record.data, field), `data.${field} must always be present`);
  }
  assert.ok(Array.isArray(record.data.mediaUrls));
  assert.equal(typeof record.data.fields, 'object');
}

test('profile.html yields one profile record with the fixture name, id, bio and counts', { timeout: 120000 }, async () => {
  const { context, page } = await openFixturePage('/ada.operator');
  try {
    const records = await extractProfile(page, { target: 'target-profile', profileId: 'acct-1' });
    assert.equal(records.length, 1, 'a profile page must produce exactly one profile record');

    const record = records[0];
    assertCanonicalRecord(record, 'profile');
    assert.equal(record.profileId, 'acct-1');
    assert.equal(record.target, 'target-profile');
    assert.equal(record.id, '100001234567890');
    assert.equal(record.data.name, 'Ada Operator');
    assert.equal(record.data.username, 'ada.operator');
    assert.match(record.data.bio, /Investigative researcher mapping public records/);
    assert.equal(record.data.followers, 3200, '"3.2K followers" must parse to 3200');
    assert.equal(record.data.friends, 1248, '"1,248 friends" must parse to 1248');
    assert.equal(record.data.photoCount, 412);
    assert.equal(record.data.verified, true);
    assert.equal(record.data.url, `${fixture.origin}/ada.operator`);
    assert.match(record.data.thumbnailUrl, /avatar_profile_ada\.jpg$/);
    assert.ok(record.data.mediaUrls.length >= 4, 'cover + three photos');
    assert.ok(record.data.mediaUrls.some((url) => /cover_photo_ada\.jpg$/.test(url)), 'cover URL captured');
    assert.ok(record.data.mediaUrls.some((url) => /photo_ada_01\.jpg$/.test(url)), 'photo URL captured');

    // Extraction metadata is attached but never leaks into the serialised record array.
    assert.equal(records.meta.extractor, 'profile');
    assert.equal(records.meta.numericId, '100001234567890');
    assert.equal(JSON.parse(JSON.stringify(records)).length, 1);
    assert.equal(JSON.stringify(records).includes('"meta"'), false);

    // The engine threads the configured target object (not just its id); it must be honoured.
    const viaObject = await extractProfile(page, {
      target: { id: 'target-object', url: `${fixture.origin}/ada.operator` },
      profileId: 'acct-1',
    });
    assert.equal(viaObject.length, 1);
    assert.equal(viaObject[0].target, 'target-object');
    assert.equal(viaObject[0].profileId, 'acct-1');
  } finally {
    await context.close();
  }
});

test('timeline.html yields 3+ post records with text, timestamp, reactions, comments and media', { timeout: 120000 }, async () => {
  const { context, page } = await openFixturePage('/timeline.html');
  try {
    const records = await extractTimeline(page, { target: 'target-profile', profileId: 'acct-1' });
    assert.ok(records.length >= 3, `expected 3+ posts, got ${records.length}`);

    for (const record of records) {
      assertCanonicalRecord(record, 'post');
      assert.ok(record.data.text && record.data.text.length > 0, `post ${record.id} has no text`);
      assert.ok(record.data.timestamp, `post ${record.id} has no timestamp`);
      assert.equal(typeof record.data.reactions, 'number', `post ${record.id} has no reaction count`);
      assert.equal(typeof record.data.comments, 'number', `post ${record.id} has no comment count`);
      assert.ok(record.data.mediaUrls.length >= 1, `post ${record.id} has no media URL`);
      assert.ok(record.url && record.url.length > 0, `post ${record.id} has no permalink url`);
      assert.equal(record.data.authorName, 'Ada Operator');
      assert.equal(record.data.authorId, '100001234567890');
      assert.equal(
        record.data.mediaUrls.some((url) => /avatar_ada_40/.test(url)),
        false,
        'the author avatar must never be counted as post media',
      );
    }

    const byId = new Map(records.map((record) => [record.id, record]));
    assert.deepEqual([...byId.keys()], ['500000000000001', '500000000000002', '500000000000003']);

    const first = byId.get('500000000000001');
    assert.match(first.data.text, /Post one text/);
    assert.equal(first.data.timestamp, new Date(1709629920 * 1000).toISOString(), 'abbr[data-utime] parsed');
    assert.equal(first.data.reactions, 142);
    assert.equal(first.data.comments, 23);
    assert.equal(first.data.shares, 5);
    assert.equal(first.data.mediaType, 'image');
    assert.match(first.url, /\/ada\.operator\/posts\/500000000000001$/);
    assert.match(first.data.mediaUrls[0], /photo_one_a\.jpg$/);

    const second = byId.get('500000000000002');
    assert.equal(second.data.reactions, 1200, '"1.2K reactions" must parse to 1200');
    assert.equal(second.data.comments, 4);
    assert.equal(second.data.timestamp, '2024-03-06T10:05:00.000Z');
    assert.match(second.url, /story_fbid=500000000000002/);

    const third = byId.get('500000000000003');
    assert.equal(third.data.comments, 7);
    assert.equal(third.data.mediaType, 'video');
    assert.match(third.data.mediaUrls[0], /video_ada_03\.mp4$/);
    assert.equal(third.data.timestamp, 'March 7, 2024 at 6:45 PM', 'a non-machine aria-label is kept verbatim');
  } finally {
    await context.close();
  }
});

test('friends.html yields 3+ friend records with id/name/url and pagination hooks', { timeout: 120000 }, async () => {
  const { context, page } = await openFixturePage('/ada.operator/friends');
  try {
    const records = await extractFriends(page, { target: 'target-profile', profileId: 'acct-1' });
    assert.ok(records.length >= 3, `expected 3+ friends, got ${records.length}`);

    for (const record of records) {
      assertCanonicalRecord(record, 'friend');
      assert.ok(record.id.length > 0);
      assert.ok(record.data.name && record.data.name.length > 0, `friend ${record.id} has no name`);
      assert.ok(record.data.url && record.data.url.startsWith(fixture.origin), `friend ${record.id} has no url`);
    }

    const ids = records.map((record) => record.id);
    assert.deepEqual(ids, ['100002', '100003', '100004', '100006']);
    assert.equal(records[0].data.name, 'Grace Friend');
    assert.equal(records[1].data.name, 'Linus Friend');
    assert.equal(records[2].data.name, 'Margaret Friend');
    assert.match(records[0].data.url, /profile\.php\?id=100002$/);
    assert.match(records[0].data.thumbnailUrl, /avatar_100002\.jpg$/);
    assert.match(records[1].data.thumbnailUrl, /avatar_100003\.jpg$/, 'data-src fallback for the avatar');
    assert.equal(records[1].data.url.includes('id='), false, 'the hovercard, not the href, supplied this id');

    assert.equal(records.meta.hasMore, true);
    assert.match(records.meta.nextUrl, /\/ada\.operator\/friends\?page=2&cursor=abc123$/);
    assert.equal(records.meta.cursor, 'abc123');
  } finally {
    await context.close();
  }
});

test('group.html yields a group record with its metadata and posts linked by parentId', { timeout: 120000 }, async () => {
  const { context, page } = await openFixturePage('/groups/123456789');
  try {
    const records = await extractGroupPage(page, { target: 'target-group', profileId: 'acct-1' });
    const group = records.find((record) => record.type === 'group');
    assert.ok(group, 'auto-detected kind must be group on a /groups/<id> URL');
    assertCanonicalRecord(group, 'group');
    assert.equal(group.id, '123456789');
    assert.equal(group.data.name, 'Dhaka Security Researchers');
    assert.equal(group.data.memberCount, 128000, '"128K members" must parse to 128000');
    assert.equal(group.data.category, 'Community');
    assert.match(group.data.bio, /security research collective/);
    assert.match(group.data.thumbnailUrl, /cover_group_security\.jpg$/);
    assert.equal(group.data.url, `${fixture.origin}/groups/123456789`);

    const posts = records.filter((record) => record.type === 'post');
    assert.ok(posts.length >= 2, `expected 2+ group posts, got ${posts.length}`);
    for (const post of posts) {
      assertCanonicalRecord(post, 'post');
      assert.equal(post.parentId, '123456789', 'a group post must point at its group');
      assert.equal(post.data.parentId, '123456789');
    }
    assert.deepEqual(posts.map((post) => post.id), ['600000000000001', '600000000000002']);
    assert.equal(posts[0].data.reactions, 64);
    assert.equal(posts[0].data.comments, 11);
    assert.ok(posts[0].data.mediaUrls.length >= 1);

    // An explicit kind from the caller bypasses auto-detection and must not duplicate the group.
    const forced = await extractGroup(page, { target: 'target-group', profileId: 'acct-1' });
    assert.equal(forced.filter((record) => record.type === 'group').length, 1);
    assert.equal(forced[0].id, '123456789');
  } finally {
    await context.close();
  }
});

test('a DOM record and a graphql record for the same id merge into one dom+graphql record', { timeout: 120000 }, async () => {
  const { context, page } = await openFixturePage('/ada.operator');
  try {
    const emitted = [];
    const glue = useExtractors({
      page,
      target: 'target-profile',
      profileId: 'acct-1',
      onRecord: (record, meta) => emitted.push({ record, meta }),
    });

    const run = await glue.run('profile');
    assert.equal(run.records.length, 1, 'the DOM extractor produced the profile record');

    // A record produced by the graphql-intel layer for the same entity: same id/type, overlapping
    // and missing fields, so both merge directions are observable.
    const graphqlRecord = normalizeEntity(
      {
        id: '100001234567890',
        __typename: 'User',
        name: 'Ada Operator (GraphQL payload)',
        username: 'ada.operator',
        category: 'Public figure',
        followers: { count: 9999 },
        friends: { total_count: 42 },
        bio: null,
      },
      { source: 'graphql', profileId: 'acct-1', target: 'target-profile' },
    );
    assert.ok(graphqlRecord, 'the graphql fixture record must be normalisable');
    assert.equal(graphqlRecord.source, 'graphql');
    assert.equal(graphqlRecord.data.followers, 9999);
    assert.equal(graphqlRecord.data.category, 'Public figure');

    const added = glue.ingest(graphqlRecord);
    assert.ok(added);
    assert.equal(added.key, 'profile:100001234567890');
    assert.equal(added.isNew, false, 'the same type+id must not create a second record');

    const records = await glue.flush();
    assert.equal(records.length, 1, 'exactly one record may survive the merge');
    assert.equal(emitted.length, 1, 'onRecord must fire once, with the merged record');

    const merged = records[0];
    assert.equal(merged.type, 'profile');
    assert.equal(merged.id, '100001234567890');
    assert.equal(merged.source, 'dom+graphql');
    assert.equal(merged.data.name, 'Ada Operator', 'DOM wins for a non-empty field');
    assert.equal(merged.data.followers, 3200, 'DOM followers win over the graphql value');
    assert.equal(merged.data.friends, 1248, 'DOM friends win over the graphql value');
    assert.equal(merged.data.category, 'Public figure', 'graphql fills a field the DOM left empty');
    assert.match(merged.data.bio, /Investigative researcher/, 'the DOM bio survives a null graphql bio');
    assert.equal(glue.stats.records, 1);
    assert.equal(glue.stats.errors, 0);
    assert.deepEqual(glue.errors, []);

    const emittedRecord = emitted[0].record;
    assert.equal(emittedRecord.source, 'dom+graphql');
    assert.equal(emitted[0].meta.key, 'profile:100001234567890');
    assert.equal(emitted[0].meta.revised, false);
  } finally {
    await context.close();
  }
});

test('RecordMerger: one record per type+id, DOM non-empty wins, graphql fills gaps, replays cannot erase', () => {
  const dom = normalizeEntity(
    {
      id: '100001234567890',
      name: 'Ada Operator',
      followers: { count: 3200 },
      friends: { count: 1248 },
      bio: 'DOM bio',
      url: 'https://www.facebook.com/ada.operator',
    },
    { source: 'dom', type: 'profile' },
  );
  const graphql = normalizeEntity(
    {
      id: '100001234567890',
      __typename: 'User',
      name: 'Ada From GraphQL',
      followers: 9999,
      category: 'Public figure',
      url: 'https://www.facebook.com/graphql.ada',
    },
    { source: 'graphql' },
  );
  assert.ok(dom && graphql);

  // DOM first, then graphql: graphql only fills gaps.
  const domFirst = new RecordMerger();
  domFirst.add(dom);
  const second = domFirst.add(graphql);
  assert.equal(second.isNew, false);
  assert.equal(domFirst.size, 1);
  assert.equal(second.record.source, 'dom+graphql');
  assert.equal(second.record.data.name, 'Ada Operator');
  assert.equal(second.record.data.followers, 3200);
  assert.equal(second.record.data.category, 'Public figure');
  assert.equal(second.record.data.url, 'https://www.facebook.com/ada.operator', 'the graphql url does not replace a DOM url');

  // GraphQL first, then DOM: DOM overrides every non-empty value it carries.
  const graphqlFirst = new RecordMerger();
  graphqlFirst.add(graphql);
  const override = graphqlFirst.add(dom);
  assert.equal(override.isNew, false);
  assert.equal(graphqlFirst.size, 1);
  assert.equal(override.record.data.name, 'Ada Operator');
  assert.equal(override.record.data.followers, 3200);
  assert.equal(override.record.data.category, 'Public figure', 'the gap graphql filled is not erased by the DOM');
  assert.equal(override.record.data.url, 'https://www.facebook.com/ada.operator', 'the DOM url wins');
  assert.equal(override.record.source, 'dom+graphql');

  // A replayed payload carrying a different value must not overwrite the stored record.
  const replay = graphqlFirst.add(
    normalizeEntity({ id: '100001234567890', __typename: 'User', followers: 1, name: 'Replayed' }, { source: 'graphql' }),
  );
  assert.equal(replay.changed, false);
  assert.equal(graphqlFirst.get('profile:100001234567890').data.followers, 3200);
  assert.equal(graphqlFirst.get('profile:100001234567890').data.name, 'Ada Operator');

  // Records without a usable key are skipped, not guessed at.
  const merger = new RecordMerger();
  assert.equal(merger.add({ type: 'profile', id: '', data: {} }), null);
  assert.equal(merger.add(null), null);
  assert.equal(merger.stats.skipped, 2);
  assert.equal(merger.size, 0);

  // Children stay separate records even when their parent merged.
  const withChild = new RecordMerger();
  withChild.add(dom);
  withChild.add(
    normalizeEntity({ id: '500000000000001', __typename: 'Story', message: { text: 'hi' }, parent_id: '100001234567890' }, { source: 'dom' }),
  );
  assert.equal(withChild.size, 2);
  assert.deepEqual(
    withChild.records().map((record) => `${record.type}:${record.id}`),
    ['profile:100001234567890', 'post:500000000000001'],
  );
});

test('useExtractors stream mode re-emits the merged record as a revision', async () => {
  const emitted = [];
  const glue = useExtractors({
    target: 'target-profile',
    profileId: 'acct-1',
    emit: 'stream',
    onRecord: (record, meta) => emitted.push({ record, meta }),
  });
  const dom = normalizeEntity(
    { id: '100001234567890', name: 'Ada Operator', followers: { count: 3200 } },
    { source: 'dom', type: 'profile' },
  );
  const graphql = normalizeEntity(
    { id: '100001234567890', __typename: 'User', category: 'Public figure' },
    { source: 'graphql' },
  );
  glue.ingest(dom);
  glue.ingest(graphql);
  const records = await glue.flush();

  assert.equal(records.length, 1);
  assert.equal(emitted.length, 2, 'the first record and one revision');
  assert.equal(emitted[0].meta.revised, false);
  assert.equal(emitted[1].meta.revised, true);
  assert.equal(emitted[1].record.source, 'dom+graphql');
  assert.equal(emitted[1].record.data.category, 'Public figure');
  assert.equal(glue.stats.revised, 1);
});

test('extractTarget dispatches to the named extractor and rejects unknown names', async () => {
  assert.ok(fixture);
  assert.equal(typeof extractTarget, 'function');
  await assert.rejects(() => extractTarget('nope', null), /name must be one of/);
  await assert.rejects(() => extractTarget('profile', null), /Playwright Page is required/);
});

test('useExtractors drains a live graphql interceptor into the DOM record', { timeout: 120000 }, async () => {
  const { context, page } = await openFixturePage('/ada.operator');
  try {
    await page.route('**/api/graphql/**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({
          data: {
            node: {
              __typename: 'User',
              id: '100001234567890',
              name: 'Ada GraphQL Payload',
              username: 'ada.operator',
              followers: { count: 9999 },
              category: 'Public figure',
            },
          },
        }),
      });
    });

    const interceptor = attachGraphqlInterceptor(page, {
      baseUrl: fixture.origin,
      graphqlPathPrefix: '/api/graphql',
      profileId: 'acct-1',
      target: 'target-profile',
    });
    const emitted = [];
    const glue = useExtractors({
      page,
      target: 'target-profile',
      profileId: 'acct-1',
      onRecord: (record) => emitted.push(record),
    });
    glue.attachGraphql(interceptor);

    const run = await glue.run('profile');
    assert.equal(run.records.length, 1);

    await page.evaluate(async () => {
      const response = await fetch('/api/graphql/?doc=ProfileQuery');
      await response.json();
    });

    // flush() drains the interceptor first, then emits one merged record per key.
    const merged = await glue.flush();
    assert.equal(merged.length, 1, 'a DOM copy plus a graphql copy must never reach the output');
    assert.equal(merged[0].type, 'profile');
    assert.equal(merged[0].id, '100001234567890');
    assert.equal(merged[0].source, 'dom+graphql');
    assert.equal(merged[0].data.name, 'Ada Operator');
    assert.equal(merged[0].data.followers, 3200);
    assert.equal(merged[0].data.category, 'Public figure');
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].source, 'dom+graphql');
    assert.ok(interceptor.stats().parsed > 0, 'the interceptor really parsed a live response');
    interceptor.detach();
  } finally {
    await context.close();
  }
});

test('extractors return empty results instead of throwing on a page with no markup', { timeout: 120000 }, async () => {
  const { context, page } = await openPage();
  try {
    await page.setContent('<!doctype html><html><head><title>Empty</title></head><body><div role="main"></div></body></html>');
    const options = { target: 'target-empty', profileId: 'acct-1' };
    assert.deepEqual(await extractProfile(page, options), []);
    assert.deepEqual(await extractFriends(page, options), []);
    assert.deepEqual(await extractTimeline(page, options), []);
    assert.deepEqual(await extractGroupPage(page, options), [], 'auto kind must not invent a group/page record');
    assert.deepEqual(await extractTarget('page', page, options), []);

    // Malformed input is a TypeError, never a silent wrong extraction.
    await assert.rejects(() => extractProfile(page, 'nope'), /options must be an object/);
    await assert.rejects(() => extractProfile(page, { now: 'yesterday' }), /options\.now/);
    await assert.rejects(() => extractGroupPage(page, { kind: 'event' }), /options\.kind/);
  } finally {
    await context.close();
  }
});

test('runAll harvests a whole target and never emits the same post twice', { timeout: 120000 }, async () => {
  const { context, page } = await openFixturePage('/groups/123456789');
  try {
    const emitted = [];
    const glue = useExtractors({ page, target: 'target-group', profileId: 'acct-1', onRecord: (record) => emitted.push(record) });
    const { results } = await glue.runAll();
    assert.equal(results.length, 4, 'profile, friends, timeline and group-page all ran');
    assert.equal(results.find((result) => result.name === 'profile').error, undefined);
    assert.equal(results.find((result) => result.name === 'friends').records.length, 0);

    const records = await glue.flush();
    const keys = records.map((record) => `${record.type}:${record.id}`);
    assert.equal(new Set(keys).size, keys.length, 'no duplicate (type, id) may reach the output');
    assert.deepEqual(keys.sort(), ['group:123456789', 'post:600000000000001', 'post:600000000000002']);

    const group = records.find((record) => record.type === 'group');
    assert.equal(group.source, 'dom');
    for (const post of records.filter((record) => record.type === 'post')) {
      assert.equal(post.parentId, '123456789', 'both extractors agree the posts belong to the group');
    }
    assert.equal(emitted.length, 3);
  } finally {
    await context.close();
  }
});

test('all fixture traffic stayed on 127.0.0.1 and nothing was requested from facebook.com', () => {
  assert.ok(fixture, 'fixture server metadata must exist');
  assert.ok(fixture.origin.startsWith('http://127.0.0.1:'), `unexpected origin ${fixture.origin}`);

  const facebook = facebookRequestUrls();
  assert.deepEqual(facebook, [], `the suite must never request facebook.com (saw ${facebook.join(', ')})`);
  assert.equal(facebook.length, 0);

  // Any request that left loopback was aborted by the tripwire; those were fixture media URLs on
  // fbcdn hosts, never facebook.com and never actually sent.
  for (const url of externalRequests) {
    const hostname = new URL(url).hostname.toLowerCase();
    assert.equal(hostname === 'facebook.com' || hostname.endsWith('.facebook.com'), false);
  }

  assert.ok(routedRequests.length >= 4, `expected several fixture page loads, saw ${routedRequests.length}`);
  assert.ok(fixturePaths.includes('/ada.operator'), 'the profile fixture was served');
  assert.ok(fixturePaths.includes('/groups/123456789'), 'the group fixture was served');
  for (const pathname of fixturePaths) {
    assert.ok(
      ROUTES.has(pathname) || pathname === '/favicon.ico',
      `fixture server answered an unexpected path: ${pathname}`,
    );
  }
});

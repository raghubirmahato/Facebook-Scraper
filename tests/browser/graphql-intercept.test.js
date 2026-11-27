/**
 * Real-browser test: `attachGraphqlInterceptor` on live Playwright responses.
 *
 * Everything is local: an http server on 127.0.0.1 serves the page, `page.route` fulfils the
 * `/api/graphql/` requests, and a context-wide tripwire aborts + records any request that is not
 * loopback. **No facebook.com traffic happens here** (asserted at the end of each test).
 *
 * Proves the acceptance criteria that cannot be unit tested:
 *   - a real `fetch()` from a real page is captured as 3+ canonical records with `source: 'graphql'`;
 *   - non-JSON/HTML/5xx responses are skipped without breaking the interceptor;
 *   - the same response twice is de-duplicated;
 *   - `detach()` stops capture;
 *   - the interceptor also works when attached to a `BrowserContext` instead of a `Page`.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { chromium } from 'playwright';

import { attachGraphqlInterceptor } from '../../src/scraper/graphql/index.js';

const PAGE_HTML = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>graphql intercept fixture</title></head>
  <body><div id="app" data-fixture="graphql-intercept">ready</div></body>
</html>`;

/**
 * A payload shaped like a `/api/graphql/` response: a viewer profile, a friends connection with
 * both `nodes` and `edges[].node`, a timeline story and two comments.
 */
const GRAPHQL_PAYLOAD = {
  data: {
    viewer: {
      __typename: 'User',
      id: '100001',
      name: 'Ada Operator',
      username: 'ada.op',
      bio: { text: 'Investigative researcher' },
      followers: { total_count: 1200 },
      friends: {
        __typename: 'FriendsConnection',
        nodes: [
          { __typename: 'User', id: '200002', name: 'Grace Friend' },
          { __typename: 'User', id: '200003', name: 'Linus Friend' },
        ],
        edges: [{ cursor: 'c1', node: { __typename: 'Friend', id: '200004', name: 'Edge Friend' } }],
      },
      timeline_stories: {
        __typename: 'StoryConnection',
        nodes: [
          {
            __typename: 'Story',
            id: '300001',
            message: { text: 'Post captured through the network layer' },
            creation_time: 1700000000,
            reactions: { count: 42 },
            comment_count: 2,
            share_count: 1,
            attachments: [{ media: { image: { uri: 'https://scontent.xx.fbcdn.net/v/photo1.jpg' } } }],
            comments: {
              nodes: [
                { __typename: 'Comment', id: '400001', text: 'First comment', created_time: 1700000100 },
                { __typename: 'Comment', id: '400002', text: 'Second comment', created_time: 1700000200 },
              ],
            },
          },
        ],
      },
    },
  },
};

/** @type {{ server: http.Server, origin: string, close: () => Promise<void> } | null} */
let fixture = null;
/** @type {import('playwright').Browser | null} */
let browser = null;

async function startFixtureServer() {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(PAGE_HTML);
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
  }
  if (fixture) await fixture.close();
});

/**
 * New context with a network tripwire: loopback traffic is allowed, everything else is aborted and
 * recorded. This is the guarantee that the suite never touches facebook.com.
 */
async function newFixtureContext() {
  const context = await browser.newContext();
  const external = [];
  await context.route('**/*', async (route) => {
    let hostname = '';
    try {
      hostname = new URL(route.request().url()).hostname;
    } catch {
      hostname = '';
    }
    if (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1') {
      await route.continue();
      return;
    }
    external.push(route.request().url());
    await route.abort();
  });
  return { context, external };
}

/** Fulfil `/api/graphql/` from the fixture payload; specific docs return hostile bodies. */
async function installGraphqlRoute(page) {
  const seen = [];
  await page.route('**/api/graphql/**', async (route) => {
    const url = new URL(route.request().url());
    const doc = url.searchParams.get('doc') ?? '';
    seen.push(doc);
    if (doc === 'HtmlDoc') {
      await route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>checkpoint required</body></html>' });
      return;
    }
    if (doc === 'NotJson') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '<html>definitely not json</html>' });
      return;
    }
    if (doc === 'ErrorDoc') {
      await route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":{"message":"rate limited"}}' });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(GRAPHQL_PAYLOAD),
    });
  });
  return seen;
}

/** Poll until `predicate()` is true (keeps the browser tests free of fixed sleeps in the happy path). */
async function waitFor(predicate, { timeoutMs = 10000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return true;
    if (Date.now() >= deadline) return predicate();
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

const EXPECTED_IDS = ['100001', '200002', '200003', '200004', '300001', '400001', '400002'];

test('captures canonical records from real page fetches over loopback', { timeout: 120000 }, async () => {
  assert.ok(fixture && browser);
  const { context, external } = await newFixtureContext();
  try {
    const page = await context.newPage();
    const docs = await installGraphqlRoute(page);

    const emitted = [];
    const interceptor = attachGraphqlInterceptor(page, {
      baseUrl: fixture.origin,
      graphqlPathPrefix: '/api/graphql',
      profileId: 'profile-1',
      target: 'target-1',
      onRecord: (record, meta) => {
        emitted.push({ record, meta });
      },
    });

    await page.goto(`${fixture.origin}/`, { waitUntil: 'domcontentloaded' });
    assert.equal(await page.locator('#app').innerText(), 'ready');

    const firstResponse = await page.evaluate(async () => {
      const response = await fetch('/api/graphql/?doc=ProbeQuery', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'doc=ProbeQuery',
      });
      const json = await response.json();
      // Hostile companions: the interceptor must skip all three without throwing.
      await fetch('/api/graphql/?doc=HtmlDoc');
      await fetch('/api/graphql/?doc=NotJson');
      await fetch('/api/graphql/?doc=ErrorDoc');
      // Replay of the same payload must not duplicate records.
      const replay = await fetch('/api/graphql/?doc=ProbeQuery', { method: 'POST', body: 'doc=ProbeQuery' });
      await replay.json();
      return json;
    });

    assert.equal(firstResponse.data.viewer.id, '100001', 'the page really fetched the fixture payload');
    assert.deepEqual(docs.sort(), ['ErrorDoc', 'HtmlDoc', 'NotJson', 'ProbeQuery', 'ProbeQuery']);

    await interceptor.flush();
    const arrived = await waitFor(() => emitted.length >= EXPECTED_IDS.length);
    assert.ok(arrived, `expected ${EXPECTED_IDS.length} records, got ${emitted.length}`);

    const records = emitted.map((entry) => entry.record);
    for (const record of records) {
      assert.equal(record.source, 'graphql');
      assert.equal(record.schemaVersion, 1);
      assert.equal(record.profileId, 'profile-1');
      assert.equal(record.target, 'target-1');
      assert.ok(Array.isArray(record.data.mediaUrls));
    }
    assert.ok(records.length >= 3, 'acceptance requires 3+ captured records');

    const byId = new Map(records.map((record) => [record.id, record]));
    assert.deepEqual([...byId.keys()].sort(), [...EXPECTED_IDS].sort());

    assert.equal(byId.get('100001').type, 'profile');
    assert.equal(byId.get('100001').data.name, 'Ada Operator');
    assert.equal(byId.get('100001').data.followers, 1200);
    assert.equal(byId.get('100001').data.username, 'ada.op');

    assert.equal(byId.get('200002').type, 'friend', 'users under the friends connection are friends');
    assert.equal(byId.get('200003').type, 'friend');
    assert.equal(byId.get('200004').type, 'friend');

    const post = byId.get('300001');
    assert.equal(post.type, 'post');
    assert.equal(post.data.text, 'Post captured through the network layer');
    assert.equal(post.data.timestamp, '2023-11-14T22:13:20.000Z');
    assert.equal(post.data.reactions, 42);
    assert.equal(post.data.comments, 2);
    assert.deepEqual(post.data.mediaUrls, ['https://scontent.xx.fbcdn.net/v/photo1.jpg']);

    const comment = byId.get('400001');
    assert.equal(comment.type, 'comment');
    assert.equal(comment.data.text, 'First comment');
    assert.equal(comment.parentId, '300001', 'the comment is parented to the enclosing post');

    const meta = emitted.find((entry) => entry.record.id === '300001').meta;
    assert.match(String(meta.url), /\/api\/graphql\/\?doc=ProbeQuery/);
    assert.equal(meta.status, 200);

    const stats = interceptor.stats();
    assert.equal(stats.matched >= 5, true, `matched=${stats.matched}`);
    assert.ok(stats.parsed >= 2, `parsed=${stats.parsed}`);
    assert.ok(stats.skippedContentType >= 1, 'the HTML response is skipped by content type');
    assert.ok(stats.skippedNonJson >= 1, 'the not-JSON response is skipped');
    assert.ok(stats.skippedStatus >= 1, 'the 500 response is skipped');
    assert.ok(stats.duplicates >= 1, 'the replayed payload is de-duplicated');
    assert.equal(stats.failed, 0, `failed=${stats.failed} lastError=${stats.lastError}`);
    assert.ok(stats.nodesVisited > 0);
    assert.equal(interceptor.records().length, EXPECTED_IDS.length);

    interceptor.detach();
    assert.equal(interceptor.attached(), false);
    await page.evaluate(() => fetch('/api/graphql/?doc=ProbeQuery', { method: 'POST', body: 'doc=ProbeQuery' }));
    await interceptor.flush();
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(emitted.length, EXPECTED_IDS.length, 'detach stops capture');

    assert.deepEqual(external, [], 'no non-loopback request was made');
  } finally {
    await context.close();
  }
});

test('attaches to a BrowserContext, not just a Page', { timeout: 120000 }, async () => {
  assert.ok(fixture && browser);
  const { context, external } = await newFixtureContext();
  try {
    const emitted = [];
    const interceptor = attachGraphqlInterceptor(context, {
      graphqlPathPrefix: '/api/graphql',
      baseUrl: fixture.origin,
      onRecord: (record) => emitted.push(record),
    });

    const page = await context.newPage();
    await installGraphqlRoute(page);
    await page.goto(`${fixture.origin}/`, { waitUntil: 'domcontentloaded' });

    await page.evaluate(async () => {
      const response = await fetch('/api/graphql/?doc=ContextLevel', { method: 'POST', body: 'doc=ContextLevel' });
      await response.json();
    });

    await interceptor.flush();
    assert.ok(await waitFor(() => emitted.length >= 3), `expected 3+ records, got ${emitted.length}`);
    assert.ok(emitted.every((record) => record.source === 'graphql'));
    assert.ok(emitted.some((record) => record.type === 'post'));
    assert.ok(emitted.some((record) => record.type === 'comment'));
    assert.equal(interceptor.attached(), true);
    interceptor.detach();
    await context.close();
    assert.equal(interceptor.attached(), false, 'closing the context must not throw');
    assert.deepEqual(external, [], 'no non-loopback request was made');
  } finally {
    await context.close().catch(() => {});
  }
});

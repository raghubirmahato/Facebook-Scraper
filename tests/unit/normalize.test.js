/**
 * Unit tests for the canonical record normaliser (contract C5): field mapping per entity type, URL
 * and timestamp coercion, the unknown-typename passthrough, record shape guarantees and safety on
 * hostile input. No browser, no network.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CANONICAL_TYPES,
  DATA_FIELDS,
  classifyTypename,
  collectMediaUrls,
  dedupeEntities,
  normalizeEntities,
  normalizeEntity,
  normalizeTimestamp,
  recordKey,
} from '../../src/scraper/graphql/normalize.js';

const NOW = new Date('2026-11-27T01:00:00.000Z');
const CTX = Object.freeze({ profileId: 'profile-1', target: 'target-1', now: NOW });

test('produces the full canonical record shape with every data key present', () => {
  const record = normalizeEntity({ __typename: 'User', id: '100001', name: 'Ada Operator' }, CTX);
  assert.ok(record);
  assert.deepEqual(Object.keys(record), [
    'schemaVersion',
    'type',
    'id',
    'source',
    'typename',
    'profileId',
    'target',
    'parentId',
    'url',
    'capturedAt',
    'data',
  ]);
  assert.equal(record.schemaVersion, 1);
  assert.equal(record.type, 'profile');
  assert.equal(record.id, '100001');
  assert.equal(record.source, 'graphql');
  assert.equal(record.typename, 'User');
  assert.equal(record.profileId, 'profile-1');
  assert.equal(record.target, 'target-1');
  assert.equal(record.capturedAt, '2026-11-27T01:00:00.000Z');
  assert.deepEqual(Object.keys(record.data), [...DATA_FIELDS]);
  assert.ok(CANONICAL_TYPES.includes(record.type));
  // Every data key is materialised, so CSV columns never shift between runs.
  assert.equal(record.data.followers, null);
  assert.deepEqual(record.data.mediaUrls, []);
  assert.deepEqual(record.data.fields, {});
  assert.equal(record.data.fields.constructor, Object);
});

test('maps a User to a profile with bio, counts, verified flag and a synthesised URL', () => {
  const entity = {
    __typename: 'User',
    id: 100001,
    name: 'Ada Operator',
    username: 'ada.op',
    bio: { text: 'Investigative researcher' },
    followers: { total_count: '1200' },
    friends_count: 321,
    profile_picture: { uri: 'https://scontent.xx.fbcdn.net/v/profile.jpg' },
    is_verified: true,
  };
  const snapshot = structuredClone(entity);
  const record = normalizeEntity(entity, CTX);
  assert.ok(record);

  assert.equal(record.type, 'profile');
  assert.equal(record.id, '100001', 'numeric ids are stringified');
  assert.equal(record.data.name, 'Ada Operator');
  assert.equal(record.data.username, 'ada.op');
  assert.equal(record.data.bio, 'Investigative researcher');
  assert.equal(record.data.followers, 1200);
  assert.equal(record.data.friends, 321);
  assert.equal(record.data.verified, true);
  assert.equal(record.data.thumbnailUrl, 'https://scontent.xx.fbcdn.net/v/profile.jpg');
  assert.equal(record.url, 'https://www.facebook.com/ada.op');
  assert.equal(record.data.url, record.url);
  assert.deepEqual(record.data.mediaUrls, [], 'a profile picture is a thumbnail, not post media');
  assert.deepEqual(entity, snapshot, 'normalisation must not mutate the payload');
});

test('maps a Story to a post with text, timestamp, counts, author and media URLs', () => {
  const story = {
    __typename: 'Story',
    id: '300001',
    message: { text: 'Harvested post body' },
    creation_time: 1700000000,
    reactions: { count: 42 },
    comment_count: '7',
    share_count: 2,
    author: { id: '100001', name: 'Ada Operator' },
    url: 'https://www.facebook.com/ada.op/posts/300001',
    attachments: [{ media: { image: { uri: 'https://scontent.xx.fbcdn.net/v/photo1.jpg' } } }],
  };
  const record = normalizeEntity(story, CTX);
  assert.ok(record);

  assert.equal(record.type, 'post');
  assert.equal(record.data.text, 'Harvested post body');
  assert.equal(record.data.timestamp, '2023-11-14T22:13:20.000Z');
  assert.equal(record.data.reactions, 42);
  assert.equal(record.data.comments, 7);
  assert.equal(record.data.shares, 2);
  assert.equal(record.data.authorId, '100001');
  assert.equal(record.data.authorName, 'Ada Operator');
  assert.equal(record.url, 'https://www.facebook.com/ada.op/posts/300001');
  assert.deepEqual(record.data.mediaUrls, ['https://scontent.xx.fbcdn.net/v/photo1.jpg']);
  assert.equal(record.data.name, null);
  assert.equal(record.data.bio, null, 'a post has text, not a bio');
  assert.equal(record.parentId, null);
});

test('maps a Comment to a comment with the explicit parent post id', () => {
  const comment = {
    __typename: 'Comment',
    id: '400001',
    text: 'First!',
    created_time: '2023-11-14T22:14:00.000Z',
    parent_post_id: '300001',
    author: { id: '200002', name: 'Grace Friend' },
  };
  const record = normalizeEntity(comment, CTX);
  assert.ok(record);

  assert.equal(record.type, 'comment');
  assert.equal(record.data.text, 'First!');
  assert.equal(record.data.timestamp, '2023-11-14T22:14:00.000Z');
  assert.equal(record.parentId, '300001');
  assert.equal(record.data.parentId, '300001');
  assert.equal(record.data.authorId, '200002');
});

test('derives a comment parent from the nearest enclosing entity and skips self-references', () => {
  const withoutParent = normalizeEntity(
    { __typename: 'Comment', id: '400002', text: 'No explicit parent' },
    { ...CTX, ancestors: [{ id: '100001', typename: 'User' }, { id: '300001', typename: 'Story' }] },
  );
  assert.ok(withoutParent);
  assert.equal(withoutParent.parentId, '300001');

  const selfReferencing = normalizeEntity(
    { __typename: 'Comment', id: '400009', text: 'weird' },
    { ...CTX, ancestors: [{ id: '400009', typename: 'Comment' }, { id: '300001', typename: 'Story' }] },
  );
  assert.ok(selfReferencing);
  assert.equal(selfReferencing.parentId, '300001', 'never parent a record to itself');

  // Profiles do not inherit a parent from the payload position.
  const profile = normalizeEntity(
    { __typename: 'User', id: '200002', name: 'Grace' },
    { ...CTX, ancestors: [{ id: '300001', typename: 'Story' }] },
  );
  assert.ok(profile);
  assert.equal(profile.parentId, null);
});

test('classifies User entities under a friends connection as friends', () => {
  const contextPath = ['data', 'viewer', 'friends', 'nodes', '0'];
  const friend = normalizeEntity(
    { __typename: 'User', id: '200002', name: 'Grace Friend', friends_count: 44 },
    { ...CTX, path: contextPath },
  );
  assert.ok(friend);
  assert.equal(friend.type, 'friend');
  assert.equal(friend.data.friends, 44);
  assert.equal(friend.url, 'https://www.facebook.com/200002', 'numeric profiles still get a URL');

  // A FriendsConnection edge node is a friend even when the path is unhelpful.
  assert.equal(classifyTypename('FriendsConnection').type, 'friend');
  const edgeNode = normalizeEntity(
    { __typename: 'Friend', id: '200004', name: 'Edge Friend' },
    { ...CTX, path: ['data', 'viewer', 'friends', 'edges', '0', 'node'] },
  );
  assert.ok(edgeNode);
  assert.equal(edgeNode.type, 'friend');

  // The same user elsewhere stays a profile.
  const profile = normalizeEntity({ __typename: 'User', id: '200002', name: 'Grace Friend' }, CTX);
  assert.ok(profile);
  assert.equal(profile.type, 'profile');

  // An explicit relation overrides the payload position.
  const forced = normalizeEntity({ __typename: 'User', id: '200005' }, { ...CTX, relation: 'friend' });
  assert.ok(forced);
  assert.equal(forced.type, 'friend');
});

test('maps Photo and Video to the photo type with coherent media fields', () => {
  const photo = normalizeEntity(
    {
      __typename: 'Photo',
      id: '500001',
      name: 'Sunset',
      image: { uri: 'https://scontent.xx.fbcdn.net/v/sunset.jpg' },
      created_time: '2023-11-14T22:15:00.000Z',
    },
    CTX,
  );
  assert.ok(photo);
  assert.equal(photo.type, 'photo');
  assert.equal(photo.data.name, 'Sunset');
  assert.equal(photo.data.mediaType, 'image');
  assert.deepEqual(photo.data.mediaUrls, ['https://scontent.xx.fbcdn.net/v/sunset.jpg']);
  assert.equal(photo.data.thumbnailUrl, 'https://scontent.xx.fbcdn.net/v/sunset.jpg');

  const video = normalizeEntity(
    {
      __typename: 'Video',
      id: '600001',
      name: 'Clip',
      playable_url: 'https://video.xx.fbcdn.net/v/clip.mp4',
    },
    CTX,
  );
  assert.ok(video);
  assert.equal(video.type, 'photo', 'the canonical type set has no separate video type');
  assert.equal(video.data.mediaType, 'video');
  assert.deepEqual(video.data.mediaUrls, ['https://video.xx.fbcdn.net/v/clip.mp4']);
});

test('maps Group and Page with membership, category and canonical URLs', () => {
  const group = normalizeEntity(
    {
      __typename: 'Group',
      id: '700001',
      name: 'Harvest Group',
      member_count: 5000,
      description: 'A group about harvesting',
    },
    CTX,
  );
  assert.ok(group);
  assert.equal(group.type, 'group');
  assert.equal(group.data.name, 'Harvest Group');
  assert.equal(group.data.memberCount, 5000);
  assert.equal(group.data.bio, 'A group about harvesting');
  assert.equal(group.url, 'https://www.facebook.com/groups/700001');

  const page = normalizeEntity(
    {
      __typename: 'Page',
      id: '800001',
      name: 'NASA',
      username: 'NASA',
      category: 'Government organization',
      followers: { count: 1000000 },
      is_verified: 'true',
    },
    CTX,
  );
  assert.ok(page);
  assert.equal(page.type, 'page');
  assert.equal(page.data.category, 'Government organization');
  assert.equal(page.data.followers, 1000000);
  assert.equal(page.data.verified, true);
  assert.equal(page.url, 'https://www.facebook.com/NASA');
});

test('unknown typenames pass through as type "unknown" with their unmapped scalars', () => {
  const record = normalizeEntity(
    {
      __typename: 'MysteryWidget',
      id: 'w-1',
      name: 'Widget',
      flavor: 'spicy',
      count: 3,
      flag: true,
      nested: { a: 1 },
      __module: 'hidden',
    },
    CTX,
  );
  assert.ok(record);
  assert.equal(record.type, 'unknown');
  assert.equal(record.typename, 'MysteryWidget');
  assert.equal(record.data.name, 'Widget', 'known fields are still mapped');
  assert.deepEqual(record.data.fields, { flavor: 'spicy', count: 3, flag: true }, 'shallow scalars only');
  assert.equal(record.url, null, 'no URL is invented for an unknown type');
});

test('known types keep an empty passthrough unless includeExtra is requested', () => {
  const plain = normalizeEntity({ __typename: 'User', id: '1', mood: 'calm' }, CTX);
  assert.ok(plain);
  assert.deepEqual(plain.data.fields, {});

  const extras = normalizeEntity({ __typename: 'User', id: '1', mood: 'calm' }, { ...CTX, includeExtra: true });
  assert.ok(extras);
  assert.deepEqual(extras.data.fields, { mood: 'calm' });
});

test('a caller-forced type works for DOM-derived records without a __typename', () => {
  const record = normalizeEntity(
    { id: '900001', name: 'DOM Only', url: '/dom-only' },
    { type: 'profile', source: 'dom', baseUrl: 'https://www.facebook.com', now: NOW },
  );
  assert.ok(record);
  assert.equal(record.type, 'profile');
  assert.equal(record.source, 'dom');
  assert.equal(record.typename, null);
  assert.equal(record.url, 'https://www.facebook.com/dom-only');

  assert.throws(() => normalizeEntity({ id: '900002', __typename: 'User' }, { type: 'not-a-type' }), TypeError);
  assert.throws(() => normalizeEntity({ id: '900003', __typename: 'User' }, { type: 42 }), TypeError);
});

test('rejects non-entities: no usable id, or no typename and no forced type', () => {
  for (const input of [null, undefined, 'User', 42, [], {}, { id: '' }, { id: '   ' }, { id: 'x' }, { __typename: 'User' }]) {
    assert.equal(normalizeEntity(input), null, `input ${JSON.stringify(input)}`);
  }
  // __isEntity marks an id-bearing object as an entity even without a typename.
  const marked = normalizeEntity({ id: 'x', __isEntity: true }, CTX);
  assert.ok(marked);
  assert.equal(marked.type, 'unknown');
  assert.equal(marked.typename, null);
});

test('coerces messy scalar shapes (counts, booleans, nested text) instead of dropping them', () => {
  const record = normalizeEntity(
    {
      __typename: 'Page',
      id: '810001',
      name: { text: 'Nested Name' },
      followers_count: '1 234',
      member_count: { total_count: 12 },
      is_private: { value: 'false' },
      verified: false,
    },
    CTX,
  );
  assert.ok(record);
  assert.equal(record.data.name, 'Nested Name');
  assert.equal(record.data.followers, 1234, 'numeric strings with separators are parsed');
  assert.equal(record.data.memberCount, 12);
  assert.equal(record.data.isPrivate, false);
  assert.equal(record.data.verified, false);
});

test('collectMediaUrls only descends into media containers', () => {
  const entity = {
    url: 'https://www.facebook.com/ada.op',
    author: { name: 'Ada', url: 'https://www.facebook.com/ada.op' },
    attachments: [{ media: { image: { uri: 'https://scontent.xx.fbcdn.net/v/one.jpg' } } }],
    photos: [{ image: { url: 'https://scontent.xx.fbcdn.net/v/two.png' } }],
    thumbnail: 'https://scontent.xx.fbcdn.net/v/thumb.jpg',
  };
  assert.deepEqual(collectMediaUrls(entity), [
    'https://scontent.xx.fbcdn.net/v/one.jpg',
    'https://scontent.xx.fbcdn.net/v/two.png',
    'https://scontent.xx.fbcdn.net/v/thumb.jpg',
  ]);
  assert.deepEqual(collectMediaUrls({ url: '/relative/path.jpg' }), []);
  assert.deepEqual(collectMediaUrls(null), []);
});

test('normaliseTimestamp handles seconds, milliseconds, ISO, numeric strings and raw text', () => {
  assert.equal(normalizeTimestamp(1700000000), '2023-11-14T22:13:20.000Z');
  assert.equal(normalizeTimestamp(1700000000000), '2023-11-14T22:13:20.000Z');
  assert.equal(normalizeTimestamp('1700000000'), '2023-11-14T22:13:20.000Z');
  assert.equal(normalizeTimestamp('2023-11-14T22:13:20.000Z'), '2023-11-14T22:13:20.000Z');
  assert.equal(normalizeTimestamp({ time: 1700000000 }), '2023-11-14T22:13:20.000Z');
  assert.equal(normalizeTimestamp({ seconds: 1700000000 }), '2023-11-14T22:13:20.000Z');
  assert.equal(normalizeTimestamp('Yesterday at 09:12'), 'Yesterday at 09:12');
  assert.equal(normalizeTimestamp(''), null);
  assert.equal(normalizeTimestamp('   '), null);
  assert.equal(normalizeTimestamp(null), null);
  assert.equal(normalizeTimestamp(undefined), null);
  assert.equal(normalizeTimestamp(0), null);
  assert.equal(normalizeTimestamp(-5), null);
  assert.equal(normalizeTimestamp(Number.NaN), null);
});

test('accepts a capturedAt clock as a Date or a function', () => {
  const fromDate = normalizeEntity({ __typename: 'User', id: '1' }, { now: new Date('2026-01-02T03:04:05.000Z') });
  assert.ok(fromDate);
  assert.equal(fromDate.capturedAt, '2026-01-02T03:04:05.000Z');

  const fromFunction = normalizeEntity({ __typename: 'User', id: '1' }, { now: () => new Date('2026-02-03T04:05:06.000Z') });
  assert.ok(fromFunction);
  assert.equal(fromFunction.capturedAt, '2026-02-03T04:05:06.000Z');

  const fromNothing = normalizeEntity({ __typename: 'User', id: '1' }, { now: () => { throw new Error('clock broke'); } });
  assert.ok(fromNothing);
  assert.match(fromNothing.capturedAt, /^\d{4}-\d{2}-\d{2}T/);
});

test('normalises provenance: unknown sources fall back to graphql, ids stay strings', () => {
  const record = normalizeEntity(
    { __typename: 'User', id: ' 42 ' },
    { source: 'something-else', profileId: 100001, target: '  target-a  ', now: NOW },
  );
  assert.ok(record);
  assert.equal(record.source, 'graphql');
  assert.equal(record.profileId, '100001');
  assert.equal(record.target, 'target-a');
  assert.equal(record.id, '42');
  assert.equal(recordKey(record), 'profile:42');
});

test('normalizeEntities drops unusable entities and preserves order', () => {
  const records = normalizeEntities(
    [
      { __typename: 'User', id: '1', name: 'One' },
      null,
      42,
      { id: 'no-typename' },
      { __typename: 'Comment', id: '2', text: 'Two' },
    ],
    { now: NOW },
  );
  assert.equal(records.length, 2);
  assert.deepEqual(records.map((record) => record.id), ['1', '2']);
  assert.throws(() => normalizeEntities('nope'), TypeError);
});

test('hostile payload keys never become prototype mutations', () => {
  const hostileEntity = JSON.parse('{"__typename":"MysteryWidget","id":"p1","__proto__":{"polluted":true},"constructor":"x"}');
  const record = normalizeEntity(hostileEntity, CTX);
  assert.ok(record);
  assert.equal(record.type, 'unknown');
  assert.equal(Object.hasOwn(record.data.fields, '__proto__'), false);
  assert.equal(Object.hasOwn(record.data.fields, 'constructor'), false);
  assert.equal(Object.getPrototypeOf(record.data.fields), Object.prototype);

  const hostileRecord = {
    type: 'profile',
    id: 'p1',
    data: { fields: JSON.parse('{"__proto__":{"polluted":true}}'), mediaUrls: [] },
  };
  dedupeEntities([record, hostileRecord]);
  assert.equal({}.polluted, undefined, 'Object.prototype must stay clean');
  assert.equal(Object.prototype.polluted, undefined);
});

test('a record with every field populated never leaks a non-plain value', () => {
  const record = normalizeEntity(
    {
      __typename: 'Story',
      id: '300010',
      message: 'x'.repeat(9000),
      reactions: { count: 1 },
      comments: { total_count: 2 },
      author: { id: '5', name: 'A' },
      attachments: [{ media: { video: { playable_url: 'https://video.xx.fbcdn.net/v/x.mp4' } } }],
    },
    CTX,
  );
  assert.ok(record);
  assert.ok(record.data.text.length <= 5000, 'long text is bounded');
  assert.equal(record.data.reactions, 1);
  assert.equal(record.data.comments, 2);
  assert.deepEqual(record.data.mediaUrls, ['https://video.xx.fbcdn.net/v/x.mp4']);
  for (const [key, value] of Object.entries(record.data)) {
    assert.ok(value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || Array.isArray(value) || (typeof value === 'object' && value !== null), `data.${key}`);
  }
});

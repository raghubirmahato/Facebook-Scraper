/**
 * Canonical record normalisation (contract C5) and de-duplication.
 *
 * GraphQL payloads speak many dialects; downstream consumers (JSONL writer, CSV writer, checkpoint
 * store, daemon ledger) must speak exactly one. This module is that boundary: every entity the
 * walker finds becomes a record of a fixed shape, whatever endpoint produced it.
 *
 * Canonical record (schema version 1)
 * -----------------------------------
 * ```
 * {
 *   schemaVersion: 1,
 *   type: 'profile'|'friend'|'post'|'comment'|'photo'|'group'|'page'|'unknown',
 *   id: '100001',                 // canonical string id, never a number
 *   source: 'graphql'|'dom'|'manual',
 *   typename: 'User',             // original GraphQL __typename (null when the payload had none)
 *   profileId: '100001'|null,     // logged-in account that harvested the record
 *   target: 'profile-zuck'|null,  // configured target id
 *   parentId: '200002'|null,      // owning post / group / album when known
 *   url: 'https://www.facebook.com/zuck'|null,
 *   capturedAt: '2026-11-27T01:00:00.000Z',
 *   data: {
 *     name, username, url, bio, followers, friends, memberCount, photoCount, category,
 *     timestamp, text, reactions, comments, shares, mediaUrls: [], mediaType,
 *     thumbnailUrl, authorId, authorName, parentId, verified, isPrivate,
 *     fields: {}                  // unmapped shallow scalars (the unknown-typename passthrough)
 *   }
 * }
 * ```
 *
 * Every `data` key is ALWAYS present (`null` / `[]` / `{}` when the payload had no value) so the CSV
 * writer's column set never changes between runs, which is what makes honest incremental exports
 * possible. `Video` is folded into `type: 'photo'` with `mediaType: 'video'` because the canonical
 * type set is the mission's seven types and a video is a media asset.
 *
 * De-duplication
 * --------------
 * Records are keyed by `type:id`. The first occurrence wins for every non-empty scalar; later
 * occurrences fill gaps (a `null` name becomes a real name) and union `mediaUrls`. `fields` is merged
 * key by key with the same first-wins rule. Nothing is ever overwritten with a `null`, so a partial
 * second payload cannot erase data the first one carried.
 */
import { isPlainDataObject, normalizeEntityId } from './walker.js';

/** Bumped whenever the record shape changes in a way consumers must notice. */
export const SCHEMA_VERSION = 1;

/** The canonical record types (contract C5). */
export const CANONICAL_TYPES = Object.freeze(['profile', 'friend', 'post', 'comment', 'photo', 'group', 'page']);

/** Provenance values for `record.source`. */
export const RECORD_SOURCES = Object.freeze(['graphql', 'dom', 'manual']);

/** Ordered `data` keys. Consumers may rely on the order and on every key being present. */
export const DATA_FIELDS = Object.freeze([
  'name',
  'username',
  'url',
  'bio',
  'followers',
  'friends',
  'memberCount',
  'photoCount',
  'category',
  'timestamp',
  'text',
  'reactions',
  'comments',
  'shares',
  'mediaUrls',
  'mediaType',
  'thumbnailUrl',
  'authorId',
  'authorName',
  'parentId',
  'verified',
  'isPrivate',
  'fields',
]);

/** Base used to turn site-relative paths into absolute URLs; overridable per call. */
export const DEFAULT_BASE_URL = 'https://www.facebook.com';

/** Normalised `__typename` -> canonical type. Keys have no punctuation and are lower case. */
export const TYPENAME_TYPES = Object.freeze({
  user: 'profile',
  users: 'profile',
  profile: 'profile',
  userprofile: 'profile',
  facebookuser: 'profile',
  appuser: 'profile',
  actor: 'profile',
  account: 'profile',
  person: 'profile',
  individual: 'profile',
  friend: 'friend',
  friends: 'friend',
  friendship: 'friend',
  friendrequest: 'friend',
  friendlistitem: 'friend',
  contact: 'friend',
  story: 'post',
  post: 'post',
  feedstory: 'post',
  timelinepost: 'post',
  timelinestory: 'post',
  timelineunit: 'post',
  comment: 'comment',
  storycomment: 'comment',
  commentreply: 'comment',
  reply: 'comment',
  photo: 'photo',
  image: 'photo',
  albumphoto: 'photo',
  picture: 'photo',
  video: 'photo',
  group: 'group',
  groupnode: 'group',
  groupinfo: 'group',
  groupmember: 'group',
  page: 'page',
  pagenode: 'page',
  pageinfo: 'page',
  pageprofile: 'page',
});

/** Suffixes stripped from an unknown `__typename` before one more mapping attempt. */
const TYPENAME_SUFFIXES = Object.freeze(['payload', 'connection', 'object', 'entity', 'node', 'edge', 'info', 'type', 'data']);

// -------------------------------------------------------------------------------------------------
// value coercion helpers (all total: they never throw on hostile input)
// -------------------------------------------------------------------------------------------------

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/** True for values a merge should treat as "no data". `0` and `false` are data. */
function isEmptyValue(value) {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return value.trim() === '';
  if (Array.isArray(value)) return value.length === 0;
  if (isPlainDataObject(value)) return Object.keys(value).length === 0;
  return false;
}

/** `__typename` -> lower-case alphanumeric key. */
function typenameKey(typename) {
  return String(typename).toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/** Read a dotted path (`a.b.0.c`) without throwing on missing or scalar intermediates. */
function readPath(root, dotted) {
  let current = root;
  for (const segment of String(dotted).split('.')) {
    if (current === null || typeof current !== 'object') return undefined;
    current = current[segment];
  }
  return current;
}

/** First value at any of the candidate paths that is not null/undefined/empty string. */
function pick(root, paths) {
  for (const path of paths) {
    const value = readPath(root, path);
    if (value === undefined || value === null) continue;
    if (typeof value === 'string' && value.trim() === '') continue;
    return value;
  }
  return undefined;
}

const TEXT_MAX = 5000;
const BIO_MAX = 2000;
const NAME_MAX = 500;

/** Coerce a value (or a `{text: ...}` wrapper) to trimmed, bounded text. */
function toText(value, maxLength = TEXT_MAX, depth = 0) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const text = value.trim();
    if (text === '') return null;
    return text.length > maxLength ? text.slice(0, maxLength) : text;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (isPlainDataObject(value) && depth < 2) {
    for (const key of ['text', 'text_content', 'plaintext', 'body', 'message', 'content', 'name', 'caption', 'value']) {
      const text = toText(value[key], maxLength, depth + 1);
      if (text !== null) return text;
    }
  }
  return null;
}

/** Coerce a value (or an `{id: ...}` wrapper) to a bounded string id. */
function toId(value) {
  const id = normalizeEntityId(value);
  if (id !== null) return id.length > 128 ? id.slice(0, 128) : id;
  if (isPlainDataObject(value)) return toId(value.id);
  return null;
}

/** Absolute http(s) URL from a string, or null. Relative paths are resolved against `baseUrl`. */
function toAbsoluteUrl(value, baseUrl = DEFAULT_BASE_URL) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text === '' || text.length > 2048) return null;
  if (/^https?:\/\//i.test(text)) return text;
  if (text.startsWith('//')) return `https:${text}`;
  if (text.startsWith('/')) {
    const base = typeof baseUrl === 'string' && baseUrl !== '' ? baseUrl.replace(/\/+$/, '') : DEFAULT_BASE_URL;
    return `${base}${text}`;
  }
  // A bare handle such as "zuck" is not a URL; never invent a host for it.
  return null;
}

/** URL from a string or from a `{uri|url|src|...}` media object. */
function toUrlValue(value, baseUrl) {
  if (typeof value === 'string') return toAbsoluteUrl(value, baseUrl);
  if (isPlainDataObject(value)) {
    for (const key of ['uri', 'url', 'src', 'image_url', 'photo_image_url', 'display_url', 'secure_url', 'href']) {
      const found = toUrlValue(value[key], baseUrl);
      if (found !== null) return found;
    }
  }
  return null;
}

/** First URL-valued candidate among the given paths. */
function pickUrl(root, paths, baseUrl) {
  for (const path of paths) {
    const value = readPath(root, path);
    if (value === undefined || value === null) continue;
    const url = toUrlValue(value, baseUrl);
    if (url !== null) return url;
  }
  return null;
}

/** Integer count from a number, numeric string or `{count|total_count|...}` wrapper. */
function toCount(value, depth = 0) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : null;
  if (typeof value === 'string') {
    const cleaned = value.trim().replace(/[,\s_]/g, '');
    if (cleaned === '' || !/^-?\d+(?:\.\d+)?$/.test(cleaned)) return null;
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
  }
  if (typeof value === 'boolean') return null;
  if (isPlainDataObject(value) && depth < 3) {
    for (const key of ['count', 'total_count', 'totalCount', 'total', 'value', 'number', 'sum']) {
      const count = toCount(value[key], depth + 1);
      if (count !== null) return count;
    }
  }
  return null;
}

/** Boolean from a boolean, `"true"`/`"1"`, `1`/`0` or a `{value|is_verified}` wrapper. */
function toBoolean(value, depth = 0) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value === 1 ? true : value === 0 ? false : null;
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (text === 'true' || text === '1' || text === 'yes') return true;
    if (text === 'false' || text === '0' || text === 'no') return false;
    return null;
  }
  if (isPlainDataObject(value) && depth < 2) {
    for (const key of ['value', 'is_verified', 'isVerified', 'verified', 'is_private', 'isPrivate']) {
      const flag = toBoolean(value[key], depth + 1);
      if (flag !== null) return flag;
    }
  }
  return null;
}

/**
 * Normalise an epoch-seconds, epoch-milliseconds, ISO or human timestamp to ISO 8601.
 *
 * Unparseable non-empty strings are returned verbatim (trimmed) instead of being dropped: an
 * operator can still use "Yesterday at 09:12" even though it is not a machine date. A useless
 * numeric value yields `null`.
 *
 * @param {unknown} value
 * @returns {string|null}
 */
export function normalizeTimestamp(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return isoFromEpoch(value);
  if (typeof value === 'string') {
    const text = value.trim();
    if (text === '') return null;
    if (/^\d{9,16}$/.test(text)) return isoFromEpoch(Number(text));
    const parsed = Date.parse(text);
    if (Number.isFinite(parsed)) {
      const date = new Date(parsed);
      return Number.isNaN(date.getTime()) ? text : date.toISOString();
    }
    return text.length > 64 ? text.slice(0, 64) : text;
  }
  if (isPlainDataObject(value)) {
    for (const key of ['time', 'timestamp', 'created_time', 'createdTime', 'date', 'value', 'iso']) {
      const normalised = normalizeTimestamp(value[key]);
      if (normalised !== null) return normalised;
    }
    if (typeof value.seconds === 'number') return isoFromEpoch(value.seconds);
  }
  return null;
}

function isoFromEpoch(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  // < 1e11 is treated as seconds (1e11 ms is 1973; 1e11 s is the year 5138), so both units work.
  const milliseconds = value >= 1e11 ? value : value * 1000;
  const date = new Date(milliseconds);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

// -------------------------------------------------------------------------------------------------
// typename classification
// -------------------------------------------------------------------------------------------------

/**
 * Map a `__typename` to a canonical record type.
 *
 * @param {unknown} typename
 * @param {Record<string, string>} [overrides] extra `typename -> type` pairs (case-insensitive)
 * @returns {{ type: string|null, mediaType: string|null, typename: string|null }}
 */
export function classifyTypename(typename, overrides = null) {
  if (!isNonEmptyString(typename)) return { type: null, mediaType: null, typename: null };
  const original = typename.trim();
  const key = typenameKey(original);
  if (key === '') return { type: null, mediaType: null, typename: original };

  let type = null;
  if (isPlainDataObject(overrides)) {
    for (const [candidate, mapped] of Object.entries(overrides)) {
      if (typenameKey(candidate) !== key || !isNonEmptyString(mapped)) continue;
      const normalised = mapped.trim().toLowerCase();
      if (CANONICAL_TYPES.includes(normalised) || normalised === 'unknown') {
        type = normalised;
        break;
      }
    }
  }
  if (type === null && Object.hasOwn(TYPENAME_TYPES, key)) type = TYPENAME_TYPES[key];
  if (type === null) {
    for (const suffix of TYPENAME_SUFFIXES) {
      if (!key.endsWith(suffix) || key.length <= suffix.length) continue;
      const base = key.slice(0, -suffix.length);
      if (Object.hasOwn(TYPENAME_TYPES, base)) {
        type = TYPENAME_TYPES[base];
        break;
      }
    }
  }

  const mediaType = key.includes('video') ? 'video' : key.includes('photo') || key.includes('image') ? 'image' : null;
  return { type, mediaType, typename: original };
}

const FRIEND_PATH_SEGMENTS = new Set([
  'friend',
  'friends',
  'friendslist',
  'friendsconnection',
  'friendlist',
  'mutualfriends',
  'mutualfriend',
  'friendship',
  'followers',
  'followerlist',
  'subscribers',
  'peopleyoumayknow',
]);

/** True when the entity sat under a friends/followers connection in the payload. */
function isFriendContext(path, relation) {
  if (typeof relation === 'string' && relation.toLowerCase() === 'friend') return true;
  if (!Array.isArray(path)) return false;
  for (const segment of path) {
    const key = typenameKey(segment);
    if (key !== '' && FRIEND_PATH_SEGMENTS.has(key)) return true;
  }
  return false;
}

// -------------------------------------------------------------------------------------------------
// field extraction
// -------------------------------------------------------------------------------------------------

const PATHS = Object.freeze({
  name: ['name', 'name.text', 'display_name', 'displayName', 'full_name', 'fullName', 'title'],
  username: ['username', 'user_name', 'userName', 'vanity', 'handle', 'alias', 'short_name', 'shortName'],
  bio: [
    'bio',
    'bio.text',
    'about',
    'about_me',
    'aboutMe',
    'biography',
    'bio_text',
    'intro.text',
    'intro',
    'profile_intro.text',
    'profile_intro',
    'profileIntro.text',
    'description',
  ],
  text: [
    'message',
    'message.text',
    'text',
    'text_content',
    'body',
    'caption',
    'content',
    'story',
    'snippet',
    'title',
    'description',
  ],
  url: [
    'url',
    'profile_url',
    'profileUrl',
    'link',
    'permalink_url',
    'permalinkUrl',
    'canonical_url',
    'canonicalUrl',
    'share_url',
    'shareUrl',
    'href',
    'www_url',
  ],
  thumbnailUrl: [
    'thumbnail_url',
    'thumbnailUrl',
    'thumbnail',
    'image.uri',
    'image.url',
    'image_url',
    'imageUrl',
    'photo_image_url',
    'photoImageUrl',
    'profile_picture.uri',
    'profile_picture.url',
    'profile_picture',
    'picture',
    'preview_image',
  ],
  timestamp: [
    'creation_time',
    'creationTime',
    'created_time',
    'createdTime',
    'created_at',
    'createdAt',
    'timestamp',
    'publish_time',
    'publishTime',
    'taken_at',
    'takenAt',
    'story_time',
    'storyTime',
    'date',
    'time',
  ],
  reactions: [
    'reaction_count',
    'reactionCount',
    'reactions_count',
    'reactionsCount',
    'reactions.count',
    'reactions.total_count',
    'reactions.totalCount',
    'feedback.reaction_count',
    'feedback.reactions.count',
    'top_reactions.total_count',
    'topReactions.totalCount',
    'like_count',
    'likeCount',
    'likes.count',
  ],
  comments: [
    'comment_count',
    'commentCount',
    'comments_count',
    'commentsCount',
    'comments.count',
    'comments.total_count',
    'comments.totalCount',
    'feedback.comment_count',
    'feedback.comments.count',
    'total_comment_count',
    'totalCommentCount',
  ],
  shares: ['share_count', 'shareCount', 'shares_count', 'sharesCount', 'shares.count', 'reshare_count', 'feedback.share_count'],
  followers: [
    'followers_count',
    'followersCount',
    'follower_count',
    'followerCount',
    'followers.count',
    'followers.total_count',
    'followers.totalCount',
    'subscriber_count',
    'subscriberCount',
    'subscribers_count',
    'subscribers.count',
  ],
  friends: [
    'friends_count',
    'friendsCount',
    'friend_count',
    'friendCount',
    'friends.count',
    'friends.total_count',
    'friends.totalCount',
    'mutual_friends_count',
    'mutualFriendsCount',
    'mutual_friends.count',
  ],
  memberCount: [
    'member_count',
    'memberCount',
    'members_count',
    'membersCount',
    'members.count',
    'members.total_count',
    'members.totalCount',
    'group_members.count',
    'participant_count',
    'participantCount',
  ],
  photoCount: [
    'photo_count',
    'photoCount',
    'photos_count',
    'photosCount',
    'photos.count',
    'photos.total_count',
    'photos.totalCount',
    'album_count',
    'albumCount',
    'albums.count',
  ],
  category: ['category', 'category_name', 'categoryName', 'page_category', 'profile_category', 'sub_category', 'subCategory', 'group_category'],
  authorId: ['author.id', 'owner.id', 'from.id', 'user.id', 'actor.id', 'actors.0.id', 'profile.id', 'page.id', 'creator.id'],
  authorName: ['author.name', 'owner.name', 'from.name', 'user.name', 'actor.name', 'actors.0.name', 'creator.name'],
  parentId: [
    'parent_post_id',
    'parentPostId',
    'parent_id',
    'parentId',
    'post_id',
    'postId',
    'feedback.parent_post_id',
    'feedback.parentPostId',
    'comment_parent_id',
    'story_id',
    'storyId',
  ],
  mediaType: ['media_type', 'mediaType', 'type'],
  verified: ['is_verified', 'isVerified', 'verified', 'is_verified_page'],
  isPrivate: ['is_private', 'isPrivate', 'privacy.is_private', 'privacy.isPrivate'],
});

/** Root-level keys that hold a media URL directly (not the entity's own `url`). */
const ROOT_MEDIA_KEYS = new Set([
  'photoimageurl',
  'imageurl',
  'displayurl',
  'thumbnailurl',
  'mediaurl',
  'playableurl',
  'playableurlhd',
  'hdsrc',
  'browsernativehdurl',
  'videourl',
  'previewimageurl',
  'secureurl',
  'thumbnail',
]);

/** Keys inside a media container that hold a URL. */
const MEDIA_VALUE_KEYS = new Set([
  ...ROOT_MEDIA_KEYS,
  'url',
  'uri',
  'src',
  'imageuri',
  'thumbnail',
  'large',
  'small',
]);

/** Object keys that open a media container. */
const MEDIA_CONTAINER_KEYS = new Set([
  'media',
  'medias',
  'mediaurls',
  'attachments',
  'attachment',
  'attachedmedia',
  'image',
  'images',
  'photo',
  'photos',
  'picture',
  'pictures',
  'preview',
  'previewimage',
  'thumbnail',
  'thumbnailimage',
  'thumbnails',
  'imageset',
  'video',
  'videos',
  'album',
]);

const MAX_MEDIA_URLS = 32;

function mediaKey(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function pushMediaUrl(out, value, baseUrl, max) {
  if (out.length >= max) return;
  const url = toAbsoluteUrl(value, baseUrl);
  if (url === null) return;
  if (!out.includes(url)) out.push(url);
}

/**
 * Collect media URLs (photos, videos, thumbnails) from an entity.
 *
 * Only media containers are descended into (`media`, `attachments`, `image`, `photos`, `thumbnail`,
 * `video`, ...) plus a small set of root-level media keys. Walking the whole entity would put an
 * author's profile link into a post's `mediaUrls`, which is exactly the kind of quiet data corruption
 * a scraper must avoid.
 *
 * @param {Record<string, unknown>} entity
 * @param {{ baseUrl?: string, max?: number }} [options]
 * @returns {string[]}
 */
export function collectMediaUrls(entity, { baseUrl = DEFAULT_BASE_URL, max = MAX_MEDIA_URLS } = {}) {
  const out = [];
  const limit = Number.isInteger(max) && max > 0 ? Math.min(max, 256) : MAX_MEDIA_URLS;
  if (!isPlainDataObject(entity)) return out;

  const walk = (node, depth, inside) => {
    if (out.length >= limit || depth > 6) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1, inside);
      return;
    }
    if (!isPlainDataObject(node)) return;
    for (const [key, value] of Object.entries(node)) {
      const normalised = mediaKey(key);
      if (typeof value === 'string') {
        if (inside ? MEDIA_VALUE_KEYS.has(normalised) : ROOT_MEDIA_KEYS.has(normalised)) {
          pushMediaUrl(out, value, baseUrl, limit);
        }
        continue;
      }
      if (value !== null && typeof value === 'object' && (inside || MEDIA_CONTAINER_KEYS.has(normalised))) {
        walk(value, depth + 1, true);
      }
    }
  };
  walk(entity, 0, false);
  return out;
}

/**
 * Root-level keys the field table already maps. The passthrough `fields` object omits them so it
 * contains only information the canonical record would otherwise lose.
 */
const CONSUMED_ROOT_KEYS = (() => {
  const consumed = new Set(['id', '__typename', '__isEntity']);
  for (const paths of Object.values(PATHS)) {
    for (const path of paths) {
      if (!path.includes('.')) consumed.add(path);
    }
  }
  return consumed;
})();

/** Shallow scalar fields, for the unknown-typename passthrough / optional extras. */
function shallowScalars(entity, { max = 40, maxLength = 512 } = {}) {
  const out = {};
  let count = 0;
  for (const [key, value] of Object.entries(entity)) {
    if (count >= max) break;
    if (CONSUMED_ROOT_KEYS.has(key) || key.startsWith('__') || isUnsafeObjectKey(key)) continue;
    if (typeof value === 'string') {
      const text = value.trim();
      if (text === '') continue;
      out[key] = text.length > maxLength ? text.slice(0, maxLength) : text;
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value;
    } else {
      continue;
    }
    count += 1;
  }
  return out;
}

/** Join a base URL and a handle, refusing anything that is not a plausible path segment. */
function joinUrl(baseUrl, part) {
  const base = typeof baseUrl === 'string' && baseUrl !== '' ? baseUrl.replace(/\/+$/, '') : DEFAULT_BASE_URL;
  if (!isNonEmptyString(part)) return null;
  const text = String(part).trim();
  if (text.length > 200 || !/^[A-Za-z0-9._-]+$/.test(text)) return null;
  return `${base}/${text}`;
}

function emptyData() {
  /** @type {Record<string, unknown>} */
  const data = {};
  for (const field of DATA_FIELDS) {
    if (field === 'mediaUrls') data[field] = [];
    else if (field === 'fields') data[field] = {};
    else data[field] = null;
  }
  return data;
}

// -------------------------------------------------------------------------------------------------
// normalisation
// -------------------------------------------------------------------------------------------------

/**
 * @typedef {{
 *   profileId?: string|null, target?: string|null, source?: string, path?: string[], ancestors?: Array<{id: string, typename: string|null}>,
 *   baseUrl?: string, now?: Date|(() => Date), includeExtra?: boolean, relation?: string|null, typenameMap?: Record<string, string>|null,
 *   maxMediaUrls?: number, defaultSource?: string, type?: string
 * }} NormalizeOptions
 */

/**
 * Normalise one entity object into the canonical record.
 *
 * Returns `null` for anything that is not a usable entity (not a plain object, or no usable id), so
 * callers can stream every candidate straight through without branching.
 *
 * @param {Record<string, unknown>} entity
 * @param {NormalizeOptions} [options]
 * @returns {Record<string, unknown>|null}
 */
export function normalizeEntity(entity, options = {}) {
  if (!isPlainDataObject(entity)) return null;
  const opts = options ?? {};
  if (typeof opts !== 'object') throw new TypeError('normalizeEntity: options must be an object');

  const id = toId(entity.id);
  if (id === null) return null;

  const baseUrl = typeof opts.baseUrl === 'string' && opts.baseUrl !== '' ? opts.baseUrl : DEFAULT_BASE_URL;
  const path = Array.isArray(opts.path) ? opts.path.filter((segment) => typeof segment === 'string') : [];
  const ancestors = Array.isArray(opts.ancestors) ? opts.ancestors : [];

  const typename = isNonEmptyString(entity.__typename) ? entity.__typename.trim() : null;
  const classification = classifyTypename(typename, opts.typenameMap ?? null);

  // A caller that already knows the type (DOM extractors, replayed fixtures) can force it; otherwise
  // the typename decides. An id-only object is NOT an entity (wrappers and cursors carry ids), so it
  // is rejected unless it is explicitly marked with __isEntity.
  let forcedType = null;
  if (opts.type !== undefined && opts.type !== null) {
    if (typeof opts.type !== 'string') throw new TypeError('normalizeEntity: options.type must be a string');
    forcedType = opts.type.trim().toLowerCase();
    if (forcedType === '' || (!CANONICAL_TYPES.includes(forcedType) && forcedType !== 'unknown')) {
      throw new TypeError(
        `normalizeEntity: options.type must be one of ${CANONICAL_TYPES.join(', ')}, unknown (got "${opts.type}")`,
      );
    }
  }

  let type = forcedType;
  if (type === null) {
    type = classification.type;
    if (type === null) {
      if (typename === null && entity.__isEntity !== true) return null;
      type = 'unknown';
    } else if (type === 'profile' && isFriendContext(path, opts.relation ?? null)) {
      type = 'friend';
    }
  }

  const data = emptyData();
  const isProfileLike = type === 'profile' || type === 'friend';
  const hasBio = isProfileLike || type === 'group' || type === 'page' || type === 'unknown';
  const hasText = type === 'post' || type === 'comment' || type === 'photo' || type === 'unknown';

  data.name = toText(pick(entity, PATHS.name), NAME_MAX);
  data.username = toText(pick(entity, PATHS.username), 200);
  data.url = pickUrl(entity, PATHS.url, baseUrl);
  if (hasBio) data.bio = toText(pick(entity, PATHS.bio), BIO_MAX);
  if (hasText) data.text = toText(pick(entity, PATHS.text), TEXT_MAX);

  const timestampValue = pick(entity, PATHS.timestamp);
  data.timestamp = normalizeTimestamp(timestampValue);

  data.reactions = toCount(pick(entity, PATHS.reactions));
  data.comments = toCount(pick(entity, PATHS.comments));
  data.shares = toCount(pick(entity, PATHS.shares));
  data.followers = toCount(pick(entity, PATHS.followers));
  data.friends = toCount(pick(entity, PATHS.friends));
  data.memberCount = toCount(pick(entity, PATHS.memberCount));
  data.photoCount = toCount(pick(entity, PATHS.photoCount));
  data.category = toText(pick(entity, PATHS.category), 200);
  data.authorId = toId(pick(entity, PATHS.authorId));
  data.authorName = toText(pick(entity, PATHS.authorName), NAME_MAX);
  data.thumbnailUrl = pickUrl(entity, PATHS.thumbnailUrl, baseUrl);
  data.verified = toBoolean(pick(entity, PATHS.verified));
  data.isPrivate = toBoolean(pick(entity, PATHS.isPrivate));

  const mediaType = toText(pick(entity, PATHS.mediaType), 32);
  data.mediaType = classification.mediaType ?? (mediaType !== null && /^(?:image|photo|video)$/i.test(mediaType) ? mediaType.toLowerCase() : null);
  data.mediaUrls = collectMediaUrls(entity, { baseUrl, max: opts.maxMediaUrls ?? MAX_MEDIA_URLS });

  // parentId: explicit field first, then the nearest enclosing entity (a comment's post, a post's
  // group) for the types where "what does this belong to" is meaningful.
  let parentId = toId(pick(entity, PATHS.parentId));
  if (parentId === null && (type === 'comment' || type === 'photo' || type === 'post')) {
    for (let index = ancestors.length - 1; index >= 0; index -= 1) {
      const ancestorId = toId(ancestors[index]?.id);
      if (ancestorId !== null && ancestorId !== id) {
        parentId = ancestorId;
        break;
      }
    }
  }
  data.parentId = parentId;

  // Synthesised canonical URLs keep records clickable even when the payload omits the link.
  if (data.url === null) {
    const handle = data.username;
    if (isProfileLike || type === 'page') {
      data.url = joinUrl(baseUrl, handle ?? id);
    } else if (type === 'group') {
      const base = baseUrl.replace(/\/+$/, '');
      const groupHandle = isNonEmptyString(handle) ? handle.trim() : id;
      data.url = /^[A-Za-z0-9._-]+$/.test(groupHandle) ? `${base}/groups/${groupHandle}` : null;
    }
  }

  if (type === 'unknown' || opts.includeExtra === true) {
    data.fields = shallowScalars(entity);
  }

  let capturedAt;
  try {
    const nowValue = typeof opts.now === 'function' ? opts.now() : opts.now;
    const date = nowValue instanceof Date ? nowValue : new Date();
    capturedAt = Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
  } catch {
    capturedAt = new Date().toISOString();
  }

  const source = isNonEmptyString(opts.source) ? opts.source.trim() : 'graphql';
  const profileId = toId(opts.profileId ?? null);
  const target = typeof opts.target === 'string' && opts.target.trim() !== '' ? opts.target.trim() : null;

  return {
    schemaVersion: SCHEMA_VERSION,
    type,
    id,
    source: RECORD_SOURCES.includes(source) ? source : 'graphql',
    typename,
    profileId,
    target,
    parentId,
    url: data.url,
    capturedAt,
    data,
  };
}

/**
 * Normalise a list of entities, dropping the unusable ones.
 * @param {unknown[]} entities
 * @param {NormalizeOptions} [options]
 * @returns {Array<Record<string, unknown>>}
 */
export function normalizeEntities(entities, options = {}) {
  if (!Array.isArray(entities)) throw new TypeError('normalizeEntities: expected an array of entities');
  const out = [];
  for (const entity of entities) {
    const record = normalizeEntity(entity, options);
    if (record !== null) out.push(record);
  }
  return out;
}

// -------------------------------------------------------------------------------------------------
// de-duplication
// -------------------------------------------------------------------------------------------------

/**
 * Canonical de-duplication key for a record: `type:id`, or `null` when the record is not usable.
 * @param {unknown} record
 * @returns {string|null}
 */
export function recordKey(record) {
  if (!isPlainDataObject(record)) return null;
  const type = typeof record.type === 'string' && record.type.trim() !== '' ? record.type.trim() : null;
  const id = toId(record.id);
  if (type === null || id === null) return null;
  return `${type}:${id}`;
}

function cloneRecord(record) {
  try {
    return structuredClone(record);
  } catch {
    /* fall through: a value with a hostile getter or a non-cloneable member */
  }
  try {
    return JSON.parse(JSON.stringify(record));
  } catch {
    return { ...record };
  }
}

/**
 * Keys that would mutate a prototype when assigned to a plain object. Payload keys are untrusted, so
 * a `{"__proto__": {...}}` field must never become an assignment target.
 */
function isUnsafeObjectKey(key) {
  return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

/**
 * Merge `incoming` into `target` in place. First non-empty scalar wins; gaps are filled; `mediaUrls`
 * and `fields` are unioned. Returns true when the merge actually added information.
 */
function mergeInto(target, incoming) {
  let changed = false;
  for (const field of ['typename', 'profileId', 'target', 'parentId', 'url']) {
    if (outOverwriteNeeded(target[field], incoming?.[field])) {
      target[field] = incoming[field];
      changed = true;
    }
  }
  const targetData = isPlainDataObject(target.data) ? target.data : {};
  const incomingData = isPlainDataObject(incoming?.data) ? incoming.data : {};
  for (const field of DATA_FIELDS) {
    if (field === 'fields') continue;
    if (field === 'mediaUrls') {
      const incomingList = Array.isArray(incomingData.mediaUrls) ? incomingData.mediaUrls : [];
      const merged = Array.isArray(targetData.mediaUrls) ? [...targetData.mediaUrls] : [];
      for (const url of incomingList) {
        if (typeof url !== 'string' || url === '') continue;
        if (!merged.includes(url)) {
          merged.push(url);
          changed = true;
        }
      }
      targetData.mediaUrls = merged;
      continue;
    }
    if (outOverwriteNeeded(targetData[field], incomingData[field])) {
      targetData[field] = incomingData[field];
      changed = true;
    }
  }
  const targetFields = isPlainDataObject(targetData.fields) ? { ...targetData.fields } : {};
  const incomingFields = isPlainDataObject(incomingData.fields) ? incomingData.fields : {};
  for (const [key, value] of Object.entries(incomingFields)) {
    if (isUnsafeObjectKey(key) || key.startsWith('__')) continue;
    if (outOverwriteNeeded(targetFields[key], value)) {
      targetFields[key] = value;
      changed = true;
    }
  }
  targetData.fields = targetFields;
  target.data = targetData;
  return changed;
}

/** True when target is empty and incoming carries data. */
function outOverwriteNeeded(target, incoming) {
  return isEmptyValue(target) && !isEmptyValue(incoming);
}

/**
 * Streaming de-duplicator. `add()` returns the stored (merged) record plus flags so a consumer can
 * decide whether a duplicate is worth re-emitting (only when it added fields).
 */
export class RecordDeduper {
  /** @param {{ onDuplicate?: (stored: object, incoming: object, info: { key: string, changed: boolean }) => void }} [options] */
  constructor(options = {}) {
    this._map = new Map();
    this._order = [];
    this._onDuplicate = typeof options?.onDuplicate === 'function' ? options.onDuplicate : null;
    this.duplicates = 0;
    this.added = 0;
  }

  get size() {
    return this._map.size;
  }

  /**
   * Add one record.
   * @param {Record<string, unknown>} record
   * @returns {{ key: string|null, record: Record<string, unknown>|null, isNew: boolean, duplicate: boolean, changed: boolean }}
   */
  add(record) {
    const key = recordKey(record);
    if (key === null) {
      return { key: null, record: null, isNew: false, duplicate: false, changed: false };
    }
    this.added += 1;
    const existing = this._map.get(key);
    if (existing === undefined) {
      const stored = cloneRecord(record);
      this._map.set(key, stored);
      this._order.push(key);
      return { key, record: stored, isNew: true, duplicate: false, changed: true };
    }
    this.duplicates += 1;
    const changed = mergeInto(existing, record);
    if (this._onDuplicate) {
      try {
        this._onDuplicate(existing, record, { key, changed });
      } catch {
        /* a consumer hook must never break de-duplication */
      }
    }
    return { key, record: existing, isNew: false, duplicate: true, changed };
  }

  /** Stored records in first-seen order (live references - treat as read-only). */
  records() {
    return this._order.map((key) => this._map.get(key)).filter(Boolean);
  }

  /** Stored record for a key, or null. */
  get(key) {
    return typeof key === 'string' ? this._map.get(key) ?? null : null;
  }

  has(key) {
    return typeof key === 'string' && this._map.has(key);
  }

  clear() {
    this._map.clear();
    this._order = [];
    this.duplicates = 0;
    this.added = 0;
  }
}

/**
 * Create a streaming de-duplicator (used by the interceptor).
 * @param {{ onDuplicate?: Function }} [options]
 * @returns {RecordDeduper}
 */
export function createDeduper(options = {}) {
  return new RecordDeduper(options);
}

/**
 * Merge records that share a `(type, id)` key. First occurrence wins for conflicting values; later
 * occurrences fill empty fields and union media URLs. Records without a usable key are dropped.
 *
 * @param {unknown[]} records
 * @param {{ onDuplicate?: Function }} [options]
 * @returns {Array<Record<string, unknown>>}
 */
export function dedupeEntities(records, options = {}) {
  if (!Array.isArray(records)) throw new TypeError('dedupeEntities: expected an array of records');
  const deduper = createDeduper(options);
  for (const record of records) deduper.add(record);
  return deduper.records();
}

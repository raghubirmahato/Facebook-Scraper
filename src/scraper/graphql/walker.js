/**
 * Generic, cycle-safe entity walker for untrusted GraphQL payloads.
 *
 * Why a walker instead of hand-written parsers
 * --------------------------------------------
 * Facebook's `/api/graphql/` responses change shape constantly: the same data arrives nested under
 * `data.viewer`, `data.node`, `edges[].node`, `nodes[]`, `feedback`, `attachments`, ... and field
 * names differ between endpoints (`id` vs `userID`, `creation_time` vs `created_time`). A parser that
 * knows the exact shape breaks on every deploy. This module therefore does the opposite: it walks
 * *any* JSON tree, recognises objects that look like graph entities, and hands them to a normaliser.
 *
 * Entity recognition (never guessed from depth or key names):
 *   - a plain object whose `id` is a non-empty string (or a finite number, normalised to a string)
 *     together with a non-empty `__typename`, or
 *   - a plain object whose `id` is usable and that carries `__isEntity: true`, or
 *   - connection plumbing such as `nodes: [...]`, `edges: [{ node: {...} }]` is simply traversed:
 *     the wrapper has no id so it is not emitted, and the entity inside it is.
 *
 * Safety properties that the scraper depends on
 * ---------------------------------------------
 * - Iterative (explicit stack), so a 200 000 node payload cannot blow the call stack.
 * - Every visited object is remembered in a `WeakSet`, so a cyclic in-memory payload (or a shared
 *   reference appearing under two parents) terminates and an entity is emitted at most once.
 * - `maxDepth` and `maxNodes` are hard caps: hitting one stops the walk and sets a flag instead of
 *   throwing. Truncated payloads (`data: null`, half-written JSON already rejected by the caller,
 *   `{error: {...}}` envelopes) are walked normally and simply yield no entities.
 * - Scalars and non-plain objects (`Date`, `Buffer`, `Map`, class instances) are never descended
 *   into, so no host object can be walked by accident.
 * - A throwing `onEntity` callback is counted, never allowed to abort the walk: one bad consumer
 *   must not lose the rest of a page's harvest.
 *
 * A pure module: no imports, no I/O, no Playwright types. Safe to unit test standalone.
 */

/** Default maximum node depth (root object = depth 0). */
export const DEFAULT_MAX_DEPTH = 30;
/** Default maximum number of visited nodes (objects + arrays). */
export const DEFAULT_MAX_NODES = 200000;

/**
 * @typedef {{ id: string, typename: string|null }} AncestorSummary
 * @typedef {{ depth: number, path: string[], ancestors: AncestorSummary[], id: string, typename: string|null }} EntityMeta
 * @typedef {{ visitedNodes: number, objects: number, arrays: number, entities: number, duplicateRefs: number,
 *   depthLimitHit: boolean, nodeLimitHit: boolean, maxDepthReached: number, callbackErrors: number,
 *   firstCallbackError: string|null }} WalkStats
 */

function toPositiveInt(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const integer = Math.trunc(value);
  if (integer < 1) return fallback;
  return Math.min(integer, 10000000);
}

/**
 * True for values that can hold JSON payload data: plain objects (including null-prototype objects)
 * and nothing else. Arrays are handled separately by the walker.
 *
 * `Object.getPrototypeOf` is exact and cheap, and it keeps `Date`, `Buffer`, `Map`, `URL` and class
 * instances out of the walk instead of relying on `typeof value === 'object'`.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isPlainDataObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Normalise a GraphQL `id` field to a non-empty string or `null`.
 *
 * Facebook mixes numeric ids (`"id": 100001`), string ids and occasionally `{id: ...}` wrappers.
 * BigInt is accepted so a payload parsed with a reviver cannot lose precision silently.
 *
 * @param {unknown} value
 * @returns {string|null}
 */
export function normalizeEntityId(value) {
  if (typeof value === 'string') {
    const text = value.trim();
    return text === '' ? null : text;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : null;
  }
  if (typeof value === 'bigint') return value.toString();
  return null;
}

/**
 * True when `value` looks like a graph entity that should be normalised.
 *
 * Requires a usable id, plus either a non-empty `__typename` or `__isEntity === true`. An object
 * with only an id is *not* an entity: many wrappers, cursors and pagination objects carry ids
 * (for example `{"id":"cursor:123"}`), and emitting those would pollute the output.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isEntityObject(value) {
  if (!isPlainDataObject(value)) return false;
  if (normalizeEntityId(value.id) === null) return false;
  if (value.__isEntity === true) return true;
  return typeof value.__typename === 'string' && value.__typename.trim() !== '';
}

/** Materialise the persistent path chain into an array (root -> leaf). */
function materializePath(chain) {
  const out = [];
  let node = chain;
  while (node) {
    out.push(node.key);
    node = node.prev;
  }
  return out.reverse();
}

/** Materialise the persistent ancestor chain into an array (outermost -> nearest). */
function materializeAncestors(chain) {
  const out = [];
  let node = chain;
  while (node) {
    out.push({ id: node.id, typename: node.typename });
    node = node.prev;
  }
  return out.reverse();
}

/**
 * Walk a JSON payload and report every entity object found.
 *
 * Order is deterministic: depth-first, object keys in insertion order, array items by index. That
 * keeps output and tests stable, and it means a post is reported before its comments (parents come
 * before children), which is exactly what the checkpointer wants when a run is interrupted.
 *
 * @param {unknown} root parsed JSON (object, array, or anything else - scalars yield zero entities)
 * @param {{ onEntity?: (entity: Record<string, unknown>, meta: EntityMeta) => void,
 *   maxDepth?: number, maxNodes?: number }} [options]
 * @returns {WalkStats}
 */
export function walkEntities(root, options = {}) {
  const opts = options ?? {};
  if (typeof opts !== 'object') throw new TypeError('walkEntities: options must be an object');
  if (opts.onEntity !== undefined && opts.onEntity !== null && typeof opts.onEntity !== 'function') {
    throw new TypeError('walkEntities: onEntity must be a function');
  }
  const maxDepth = toPositiveInt(opts.maxDepth, DEFAULT_MAX_DEPTH);
  const maxNodes = toPositiveInt(opts.maxNodes, DEFAULT_MAX_NODES);
  const onEntity = typeof opts.onEntity === 'function' ? opts.onEntity : null;

  /** @type {WalkStats} */
  const stats = {
    visitedNodes: 0,
    objects: 0,
    arrays: 0,
    entities: 0,
    duplicateRefs: 0,
    depthLimitHit: false,
    nodeLimitHit: false,
    maxDepthReached: 0,
    callbackErrors: 0,
    firstCallbackError: null,
  };

  if (root === null || typeof root !== 'object') return stats;

  const seen = new WeakSet();
  seen.add(root);
  /** @type {Array<{ value: any, depth: number, path: any, ancestors: any }>} */
  const stack = [{ value: root, depth: 0, path: null, ancestors: null }];

  while (stack.length > 0) {
    if (stats.visitedNodes >= maxNodes) {
      stats.nodeLimitHit = true;
      break;
    }
    const frame = stack.pop();
    stats.visitedNodes += 1;
    if (frame.depth > stats.maxDepthReached) stats.maxDepthReached = frame.depth;
    const value = frame.value;

    if (Array.isArray(value)) {
      stats.arrays += 1;
      if (value.length === 0) continue;
      if (frame.depth >= maxDepth) {
        for (let index = 0; index < value.length; index += 1) {
          const child = value[index];
          if (child !== null && typeof child === 'object') {
            stats.depthLimitHit = true;
            break;
          }
        }
        continue;
      }
      // Push in reverse so the first element is visited first (LIFO stack).
      for (let index = value.length - 1; index >= 0; index -= 1) {
        const child = value[index];
        if (child === null || typeof child !== 'object') continue;
        if (seen.has(child)) {
          stats.duplicateRefs += 1;
          continue;
        }
        seen.add(child);
        stack.push({
          value: child,
          depth: frame.depth + 1,
          path: { key: String(index), prev: frame.path },
          ancestors: frame.ancestors,
        });
      }
      continue;
    }

    if (!isPlainDataObject(value)) continue;
    stats.objects += 1;

    let childAncestors = frame.ancestors;
    if (isEntityObject(value)) {
      stats.entities += 1;
      const id = normalizeEntityId(value.id);
      const typename = typeof value.__typename === 'string' && value.__typename.trim() !== ''
        ? value.__typename.trim()
        : null;
      if (onEntity) {
        /** @type {EntityMeta} */
        const meta = {
          depth: frame.depth,
          path: materializePath(frame.path),
          ancestors: materializeAncestors(frame.ancestors),
          id: id ?? '',
          typename,
        };
        try {
          onEntity(value, meta);
        } catch (err) {
          stats.callbackErrors += 1;
          if (stats.firstCallbackError === null) {
            stats.firstCallbackError = err && typeof err.message === 'string' ? err.message : String(err);
          }
        }
      }
      if (id !== null) childAncestors = { id, typename, prev: frame.ancestors };
    }

    const keys = Object.keys(value);
    if (keys.length === 0) continue;
    if (frame.depth >= maxDepth) {
      for (const key of keys) {
        const child = value[key];
        if (child !== null && typeof child === 'object') {
          stats.depthLimitHit = true;
          break;
        }
      }
      continue;
    }
    for (let index = keys.length - 1; index >= 0; index -= 1) {
      const key = keys[index];
      const child = value[key];
      if (child === null || typeof child !== 'object') continue;
      if (seen.has(child)) {
        stats.duplicateRefs += 1;
        continue;
      }
      seen.add(child);
      stack.push({ value: child, depth: frame.depth + 1, path: { key, prev: frame.path }, ancestors: childAncestors });
    }
  }

  return stats;
}

/**
 * Convenience wrapper: collect every entity (with its walk metadata) instead of streaming it.
 *
 * Only for payloads that are known to be small or already bounded by `maxNodes`; the streaming
 * `walkEntities` is what the interceptor uses so a payload never has to be materialised twice.
 *
 * @param {unknown} root
 * @param {{ maxDepth?: number, maxNodes?: number, onEntity?: Function }} [options]
 * @returns {Array<{ entity: Record<string, unknown>, meta: EntityMeta }>}
 */
export function collectEntities(root, options = {}) {
  const opts = options ?? {};
  const found = [];
  const onEntity = typeof opts.onEntity === 'function' ? opts.onEntity : null;
  walkEntities(root, {
    maxDepth: opts.maxDepth,
    maxNodes: opts.maxNodes,
    onEntity: (entity, meta) => {
      found.push({ entity, meta });
      if (onEntity) onEntity(entity, meta);
    },
  });
  return found;
}

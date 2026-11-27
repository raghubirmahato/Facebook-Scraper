/**
 * Record merger - one canonical record per `(type, id)` across the DOM and the network layer.
 *
 * The scraper harvests the same entity twice: once from rendered markup (`source: 'dom'`) and once
 * from a `/api/graphql/` payload (`source: 'graphql'`). The JSONL writer must not receive it twice,
 * and the record it does receive must keep the best value of every field.
 *
 * Merge rules (contract C5, extended for provenance)
 * --------------------------------------------------
 * 1. Records are keyed by `type:id` via `recordKey()`; a record without a usable key is counted in
 *    `stats.skipped` and dropped.
 * 2. **DOM fields win when they are non-empty.** Rendered markup is the source of truth for what the
 *    page shows; the network layer only fills gaps (`null`, `''`, `[]`, `{}` are gaps).
 * 3. A GraphQL record never overwrites a non-empty DOM value, and a second record from the same
 *    provenance never overwrites the first (first-non-empty wins), so a replayed payload cannot
 *    change a record that was already checkpointed.
 * 4. `mediaUrls` are unioned (DOM order first once a DOM record has arrived); `data.fields` is merged
 *    key by key with the same precedence.
 * 5. `source` becomes `'dom+graphql'` once both provenances contributed. That value is produced
 *    here only - `normalizeEntity` still emits just `dom` / `graphql` / `manual`.
 *
 * The merger holds the merged records in first-seen order; callers that stream (the engine, the
 * daemon) ask for {@link RecordMerger#records} at a checkpoint boundary so the file never contains
 * two rows for one entity.
 */
import { DATA_FIELDS, isPlainDataObject, recordKey } from '../graphql/index.js';

/** Top-level record fields that carry information and are merged with the same precedence. */
const TOP_FIELDS = Object.freeze(['typename', 'profileId', 'target', 'parentId', 'url']);

/** `data` fields merged value by value (mediaUrls and fields have their own rules). */
const DATA_SCALAR_FIELDS = Object.freeze(DATA_FIELDS.filter((field) => field !== 'mediaUrls' && field !== 'fields'));

/** Provenances that make a record authoritative for the fields it carries. */
function isDomRecord(record) {
  return record.source === 'dom' || record.source === 'dom+graphql';
}

/** Expand a record's provenance into its contributing sources. */
function sourceSet(record) {
  const set = new Set();
  const source = typeof record.source === 'string' ? record.source : '';
  if (source === 'dom+graphql') {
    set.add('dom');
    set.add('graphql');
  } else if (source !== '') {
    set.add(source);
  }
  return set;
}

/** Canonical provenance string for a set of contributing sources. */
function combinedSource(sources) {
  if (sources.has('dom') && sources.has('graphql')) return 'dom+graphql';
  if (sources.size === 0) return 'manual';
  if (sources.size === 1) return [...sources][0];
  return [...sources].sort().join('+');
}

/** A gap: `null`, `undefined`, `''`, `[]` or `{}`. `0` and `false` are data. */
function isEmptyValue(value) {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return value.trim() === '';
  if (Array.isArray(value)) return value.length === 0;
  if (isPlainDataObject(value)) return Object.keys(value).length === 0;
  return false;
}

function valuesEqual(left, right) {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false;
    for (let i = 0; i < left.length; i += 1) if (left[i] !== right[i]) return false;
    return true;
  }
  if (isPlainDataObject(left) && isPlainDataObject(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of leftKeys) if (left[key] !== right[key]) return false;
    return true;
  }
  return false;
}

/**
 * Pick the value that survives a merge.
 * @param {unknown} base existing value
 * @param {unknown} incoming candidate value
 * @param {boolean} incomingDominates the incoming record is DOM and the existing one is not
 */
function chooseValue(base, incoming, incomingDominates) {
  if (isEmptyValue(incoming)) return base;
  if (isEmptyValue(base)) return incoming;
  if (incomingDominates && !valuesEqual(base, incoming)) return incoming;
  return base;
}

/** Records that would mutate a prototype must never become assignment targets. */
function isUnsafeObjectKey(key) {
  return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

function clone(value) {
  try {
    return structuredClone(value);
  } catch {
    /* a hostile getter or a non-cloneable member: fall back to JSON */
  }
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return { ...value };
  }
}

function mergeUrlLists(baseList, incomingList, incomingDominates) {
  const first = incomingDominates ? incomingList : baseList;
  const second = incomingDominates ? baseList : incomingList;
  const merged = [];
  for (const list of [first, second]) {
    for (const url of list) {
      if (typeof url !== 'string' || url === '') continue;
      if (!merged.includes(url)) merged.push(url);
    }
  }
  return merged;
}

/**
 * Overlay `incoming` onto `base` in place. Returns true when the merge added or replaced information.
 * @param {Record<string, unknown>} base stored record (mutated)
 * @param {Record<string, unknown>} incoming new record
 */
function overlayRecord(base, incoming) {
  const incomingDominates = isDomRecord(incoming) && !isDomRecord(base);
  let changed = false;

  for (const field of TOP_FIELDS) {
    const before = base[field];
    const after = chooseValue(before, incoming[field], incomingDominates);
    if (after !== before) {
      base[field] = after;
      changed = true;
    }
  }

  const baseData = isPlainDataObject(base.data) ? base.data : {};
  const incomingData = isPlainDataObject(incoming.data) ? incoming.data : {};

  for (const field of DATA_SCALAR_FIELDS) {
    const before = baseData[field];
    const after = chooseValue(before, incomingData[field], incomingDominates);
    if (after !== before) {
      baseData[field] = after;
      changed = true;
    }
  }

  const baseUrls = Array.isArray(baseData.mediaUrls) ? baseData.mediaUrls : [];
  const incomingUrls = Array.isArray(incomingData.mediaUrls) ? incomingData.mediaUrls : [];
  const mergedUrls = mergeUrlLists(baseUrls, incomingUrls, incomingDominates);
  if (!valuesEqual(baseUrls, mergedUrls)) {
    baseData.mediaUrls = mergedUrls;
    changed = true;
  }

  const baseFields = isPlainDataObject(baseData.fields) ? { ...baseData.fields } : {};
  const incomingFields = isPlainDataObject(incomingData.fields) ? incomingData.fields : {};
  for (const [key, value] of Object.entries(incomingFields)) {
    if (isUnsafeObjectKey(key) || key.startsWith('__')) continue;
    const before = baseFields[key];
    const after = chooseValue(before, value, incomingDominates);
    if (after !== before) {
      baseFields[key] = after;
      changed = true;
    }
  }
  baseData.fields = baseFields;
  base.data = baseData;
  return changed;
}

/**
 * Streaming merger for canonical records.
 *
 * @example
 * const merger = new RecordMerger();
 * merger.add(domRecord);
 * merger.add(graphqlRecord);   // same type+id -> one merged record
 * merger.records();            // [{ type, id, source: 'dom+graphql', ... }]
 */
export class RecordMerger {
  /**
   * @param {{ onMerge?: (record: Record<string, unknown>, previous: Record<string, unknown>, key: string) => void }} [options]
   */
  constructor(options = {}) {
    const opts = options ?? {};
    if (typeof opts !== 'object' || Array.isArray(opts)) throw new TypeError('RecordMerger: options must be an object');
    if (opts.onMerge !== undefined && opts.onMerge !== null && typeof opts.onMerge !== 'function') {
      throw new TypeError('RecordMerger: options.onMerge must be a function');
    }
    this._entries = new Map();
    this._order = [];
    this._onMerge = typeof opts.onMerge === 'function' ? opts.onMerge : null;
    /** @type {{ added: number, merged: number, skipped: number, domGraphql: number }} */
    this.stats = { added: 0, merged: 0, skipped: 0, domGraphql: 0 };
  }

  /** Number of distinct `(type, id)` keys held. */
  get size() {
    return this._entries.size;
  }

  /**
   * Add one record.
   * @param {Record<string, unknown>} record
   * @returns {{ key: string, record: Record<string, unknown>, isNew: boolean, changed: boolean, previous: Record<string, unknown>|null }|null} null when the record is unusable
   */
  add(record) {
    if (!isPlainDataObject(record)) {
      this.stats.skipped += 1;
      return null;
    }
    const key = recordKey(record);
    if (key === null) {
      this.stats.skipped += 1;
      return null;
    }
    this.stats.added += 1;

    const existing = this._entries.get(key);
    if (existing === undefined) {
      const sources = sourceSet(record);
      const stored = { key, record: clone(record), sources };
      stored.record.source = combinedSource(sources);
      this._entries.set(key, stored);
      this._order.push(key);
      if (sources.has('dom') && sources.has('graphql')) this.stats.domGraphql += 1;
      return { key, record: stored.record, isNew: true, changed: true, previous: null };
    }

    this.stats.merged += 1;
    const previous = clone(existing.record);
    const sourceBefore = combinedSource(existing.sources);
    const changed = overlayRecord(existing.record, record);
    for (const source of sourceSet(record)) existing.sources.add(source);
    const sourceAfter = combinedSource(existing.sources);
    existing.record.source = sourceAfter;
    if (sourceBefore !== 'dom+graphql' && sourceAfter === 'dom+graphql') this.stats.domGraphql += 1;
    if (changed && this._onMerge) {
      try {
        this._onMerge(existing.record, previous, key);
      } catch {
        /* a consumer hook must never break the merge */
      }
    }
    return { key, record: existing.record, isNew: false, changed, previous };
  }

  /** Stored record for a `type:id` key, or null. */
  get(key) {
    const entry = typeof key === 'string' ? this._entries.get(key) : undefined;
    return entry ? entry.record : null;
  }

  has(key) {
    return typeof key === 'string' && this._entries.has(key);
  }

  /** Merged records in first-seen order (live references - treat as read-only). */
  records() {
    return this._order.map((key) => this._entries.get(key).record);
  }

  clear() {
    this._entries.clear();
    this._order = [];
    this.stats = { added: 0, merged: 0, skipped: 0, domGraphql: 0 };
  }
}

/**
 * Merge an array of canonical records into one record per `(type, id)`.
 * @param {unknown[]} records
 * @param {{ onMerge?: Function }} [options]
 * @returns {Array<Record<string, unknown>>}
 */
export function mergeRecords(records, options = {}) {
  if (!Array.isArray(records)) throw new TypeError('mergeRecords: expected an array of records');
  const merger = new RecordMerger(options);
  for (const record of records) merger.add(record);
  return merger.records();
}

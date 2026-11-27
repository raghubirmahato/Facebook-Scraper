/**
 * Configuration: `${ENV:NAME}` interpolation, strict validation with field-path error messages,
 * defaults, secret redaction and per-profile resolution.
 *
 * Contract
 * --------
 * - `loadConfig(path?)` returns a fully defaulted, validated config object (plus `meta`).
 * - Every directory in the returned config is an ABSOLUTE path (`userDataDir`, `stateDir`,
 *   `log.dir`, `output.dir`, `evidence.dir`), so no consumer has to join paths against the root.
 * - Any invalid input throws a `ConfigError`. The CLI maps that to exit code 2.
 * - Unknown keys are rejected (typos must not silently disable a feature). Extend the schema through
 *   the free-form `extensions` blocks instead: top level, per profile and per target.
 * - Secret-looking keys are never echoed: use `redact(value, secrets)` before logging or writing.
 *
 * Secrets
 * -------
 * `${ENV:NAME}` placeholders are resolved from `process.env` first, then from the top-level
 * `envDefaults` block. A placeholder that resolves from `envDefaults` is a *declared* default and
 * produces a `meta.warnings` entry. A placeholder that resolves from neither source is a hard
 * ConfigError, so a missing proxy password can never be silently shipped as the literal text
 * `${ENV:...}`.
 */
import path from 'node:path';
import net from 'node:net';

import { containsTraversalSegment, fromRoot, pathExists, projectRoot, readJsonFile } from './util/paths.js';

/** Error thrown for every configuration problem. `field` carries the first offending path. */
export class ConfigError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, field?: string|null, issues?: Array<{field: string, message: string}>, cause?: unknown }} [options]
   */
  constructor(message, { code = 'CONFIG_INVALID', field = null, issues = [], cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'ConfigError';
    this.code = code;
    this.field = field;
    this.issues = Array.isArray(issues) ? issues.filter(Boolean) : [];
  }
}

export const GPU_PROFILES = Object.freeze(['nvidia', 'intel', 'apple']);
export const TARGET_KINDS = Object.freeze(['profile', 'friends', 'timeline', 'group', 'page', 'posts']);
export const LOG_LEVELS = Object.freeze(['debug', 'info', 'warn', 'error', 'silent']);
export const PLATFORMS = Object.freeze(['Win32', 'MacIntel', 'Linux x86_64']);
export const OUTPUT_FORMATS = Object.freeze(['jsonl', 'csv']);
export const PROXY_PROTOCOLS = Object.freeze(['http', 'https', 'socks4', 'socks5', 'socks5h']);

export const DEFAULT_RATE_LIMIT = Object.freeze({
  /** Token bucket refill rate (actions per hour). */
  tokensPerHour: 180,
  /** Token bucket capacity (how much idle time can be banked). */
  burst: 20,
  minActionDelayMs: 900,
  maxActionDelayMs: 3500,
  /** Hard cap of actions for one run; 0 means "no per-run cap". */
  perRunBudget: 200,
  maxActionsPerHour: 180,
  maxActionsPerDay: 1500,
});

export const DEFAULT_QUIET_HOURS = Object.freeze({
  enabled: false,
  start: '01:00',
  end: '07:00',
  timezone: 'UTC',
});

export const DEFAULT_CRASH_BACKOFF = Object.freeze({
  baseMs: 5000,
  factor: 2,
  maxMs: 300000,
  maxRetries: 10,
});

export const DEFAULT_CHALLENGE_BACKOFF = Object.freeze({
  baseMs: 60000,
  factor: 2,
  maxMs: 3600000,
  maxRetries: 8,
});

/**
 * Account warm-up / trust budget. Disabled by default so existing configs behave exactly as before;
 * enabling it makes the daily action budget ramp from `minBudgetFactor` to 1.0 over `warmupDays`.
 */
export const DEFAULT_WARMUP = Object.freeze({
  enabled: false,
  accountCreatedAt: null,
  warmupDays: 14,
  minBudgetFactor: 0.15,
  challengeDecay: 0.5,
  recoveryPerDay: 0.08,
});

/** Human activity schedule: active window, session length and idle ("cover") browsing. */
export const DEFAULT_SCHEDULE = Object.freeze({
  enabled: false,
  activeStart: '08:30',
  activeEnd: '23:00',
  timezone: 'UTC',
  sessionMinMinutes: 25,
  sessionMaxMinutes: 70,
  idleBrowseProbability: 0.25,
  idleBrowseMinMs: 8000,
  idleBrowseMaxMs: 45000,
  scrollProbability: 0.8,
});

/** Proxy health probing. */
export const DEFAULT_PROXY_HEALTH = Object.freeze({
  enabled: true,
  probeUrl: 'https://api.ipify.org?format=json',
  timeoutMs: 10000,
  minScore: 0.5,
  retainDays: 7,
});

export const DEFAULT_DAEMON = Object.freeze({
  enabled: true,
  /** Pause between full target cycles. */
  cycleDelayMs: 30000,
  heartbeatIntervalMs: 15000,
  /** Watchdog treats a heartbeat older than this as stale; validated to exceed heartbeatIntervalMs. */
  watchdogStaleMs: 120000,
  /** 0 = run forever. */
  maxCycles: 0,
  /** How long a session is benched after a challenge. */
  cooldownMs: 900000,
  rotateOnUnhealthy: true,
  crashBackoff: DEFAULT_CRASH_BACKOFF,
  challengeBackoff: DEFAULT_CHALLENGE_BACKOFF,
});

export const DEFAULT_LOG = Object.freeze({
  dir: 'logs',
  level: 'info',
  maxBytes: 5 * 1024 * 1024,
  maxFiles: 5,
  console: true,
});

export const DEFAULT_OUTPUT = Object.freeze({
  dir: 'out',
  formats: Object.freeze(['jsonl', 'csv']),
  manifest: true,
});

export const DEFAULT_EVIDENCE = Object.freeze({
  dir: 'evidence',
  screenshots: true,
  /** Save the HTML snapshot next to the screenshot. */
  html: true,
  retainDays: 14,
});

export const DEFAULT_BROWSER = Object.freeze({
  headless: true,
  slowMo: 0,
  timeoutMs: 45000,
  /** null = use the bundled chromium; a string selects an installed channel ("chrome", "msedge"). */
  channel: null,
  args: Object.freeze([]),
  viewport: Object.freeze({ width: 1366, height: 768 }),
});

export const DEFAULT_AUTH = Object.freeze({
  /** Cookie that proves the session is logged in. */
  detectCookie: 'c_user',
  loginTimeoutMs: 300000,
  exportStorageState: true,
  /** Optional cookies file (Playwright storageState JSON or Netscape cookies.txt) imported by `login`. */
  cookiesImportFile: null,
});

export const DEFAULT_FINGERPRINT = Object.freeze({
  gpuProfile: 'nvidia',
  /** null = the session store assigns one and persists it; never regenerate per page. */
  seed: null,
  canvasNoise: true,
  audioNoise: true,
  webglMask: true,
  webrtcShield: true,
  baseHardening: true,
  /** null = derive from the real browser UA with every automation token scrubbed. */
  userAgent: null,
  platform: 'Win32',
  languages: Object.freeze(['en-US', 'en']),
  locale: 'en-US',
  /** null = leave the browser default (keeps it consistent with the host). */
  timezone: null,
  hardwareConcurrency: 8,
  deviceMemory: 8,
  screen: Object.freeze({ width: 1920, height: 1080, colorDepth: 24, devicePixelRatio: 1 }),
});

const TOP_KEYS = Object.freeze([
  'version',
  'envDefaults',
  'baseUrl',
  'graphqlPathPrefix',
  'log',
  'output',
  'evidence',
  'browser',
  'auth',
  'daemon',
  'warmup',
  'schedule',
  'proxyHealth',
  'allowedPublicIps',
  'proxyPool',
  'rateLimit',
  'quietHours',
  'profiles',
  'targets',
  'extensions',
]);

const PROFILE_KEYS = Object.freeze([
  'name',
  'enabled',
  'userDataDir',
  'stateDir',
  'proxy',
  'allowedPublicIps',
  'rateLimit',
  'quietHours',
  'fingerprint',
  'targets',
  'notes',
  'extensions',
]);

const FINGERPRINT_KEYS = Object.freeze([
  'gpuProfile',
  'seed',
  'canvasNoise',
  'audioNoise',
  'webglMask',
  'webrtcShield',
  'baseHardening',
  'userAgent',
  'platform',
  'languages',
  'locale',
  'timezone',
  'hardwareConcurrency',
  'deviceMemory',
  'screen',
]);

const SCREEN_KEYS = Object.freeze(['width', 'height', 'colorDepth', 'devicePixelRatio']);
const PROXY_KEYS = Object.freeze(['id', 'server', 'username', 'password', 'enabled', 'region', 'label']);
const RATE_LIMIT_KEYS = Object.freeze(Object.keys(DEFAULT_RATE_LIMIT));
const QUIET_HOURS_KEYS = Object.freeze(['enabled', 'start', 'end', 'timezone', 'days']);
const TARGET_KEYS = Object.freeze([
  'id',
  'kind',
  'url',
  'label',
  'enabled',
  'incremental',
  'maxItems',
  'maxScrolls',
  'includeMedia',
  'profiles',
  'extensions',
]);

const PROFILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TARGET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const LANGUAGE_PATTERN = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*$/;
const TIME_OF_DAY_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const ENV_PLACEHOLDER_PATTERN = /\$\{ENV:([A-Za-z_][A-Za-z0-9_]*)\}/g;

// -------------------------------------------------------------------------------------------------
// small helpers
// -------------------------------------------------------------------------------------------------

/** @returns {boolean} */
export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function typeName(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (value instanceof Date) return 'date';
  return typeof value;
}

function fieldPath(base, key) {
  return base ? `${base}.${key}` : String(key);
}

class Collector {
  constructor() {
    /** @type {Array<{field: string, message: string}>} */
    this.issues = [];
  }

  add(field, message) {
    this.issues.push({ field: field || '<root>', message });
  }

  get failed() {
    return this.issues.length > 0;
  }
}

function buildConfigError(collector, source, code = 'CONFIG_INVALID') {
  const issues = collector.issues;
  const shown = issues.slice(0, 10).map((issue) => `  - ${issue.field}: ${issue.message}`);
  if (issues.length > 10) shown.push(`  - ... and ${issues.length - 10} more problem(s)`);
  const message = `invalid configuration in ${source}: ${issues.length} problem(s)\n${shown.join('\n')}`;
  return new ConfigError(message, { code, field: issues[0]?.field ?? null, issues });
}

function asObject(c, value, field, { keys = null, required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) c.add(field, 'is required (expected an object)');
    return undefined;
  }
  if (!isPlainObject(value)) {
    c.add(field, `must be an object (got ${typeName(value)})`);
    return undefined;
  }
  if (keys) {
    for (const key of Object.keys(value)) {
      if (!keys.includes(key)) c.add(fieldPath(field, key), `unknown key (allowed: ${keys.join(', ')})`);
    }
  }
  return value;
}

function asInt(c, value, field, { min, max, def, required = false, allowed = null } = {}) {
  if (value === undefined || value === null) {
    if (required) c.add(field, 'is required (expected an integer)');
    return def;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    c.add(field, `must be an integer (got ${typeName(value) === 'number' ? value : typeName(value)})`);
    return def;
  }
  if (allowed && !allowed.includes(value)) {
    c.add(field, `must be one of ${allowed.join(', ')} (got ${value})`);
    return def;
  }
  if (min !== undefined && value < min) {
    c.add(field, `must be >= ${min} (got ${value})`);
    return def;
  }
  if (max !== undefined && value > max) {
    c.add(field, `must be <= ${max} (got ${value})`);
    return def;
  }
  return value;
}

function asNumber(c, value, field, { min, max, def, required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) c.add(field, 'is required (expected a number)');
    return def;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    c.add(field, `must be a finite number (got ${typeName(value) === 'number' ? value : typeName(value)})`);
    return def;
  }
  if (min !== undefined && value < min) {
    c.add(field, `must be >= ${min} (got ${value})`);
    return def;
  }
  if (max !== undefined && value > max) {
    c.add(field, `must be <= ${max} (got ${value})`);
    return def;
  }
  return value;
}

function asBool(c, value, field, def) {
  if (value === undefined || value === null) return def;
  if (typeof value !== 'boolean') {
    c.add(field, `must be a boolean (got ${typeName(value)})`);
    return def;
  }
  return value;
}

function asString(c, value, field, { def, required = false, maxLength = 4096, pattern = null, patternHint = null, allowEmpty = false, trim = true } = {}) {
  if (value === undefined || value === null) {
    if (required) c.add(field, 'is required (expected a string)');
    return def;
  }
  if (typeof value !== 'string') {
    c.add(field, `must be a string (got ${typeName(value)})`);
    return def;
  }
  const text = trim ? value.trim() : value;
  if (!allowEmpty && text === '') {
    c.add(field, 'must not be empty');
    return def;
  }
  if (text.length > maxLength) {
    c.add(field, `must be at most ${maxLength} characters (got ${text.length})`);
    return text.slice(0, maxLength);
  }
  if (pattern && !pattern.test(text)) {
    c.add(field, `must match ${patternHint ?? String(pattern)} (got ${JSON.stringify(text)})`);
    return def;
  }
  return text;
}

function asEnum(c, value, field, values, def) {
  if (value === undefined || value === null) return def;
  if (typeof value !== 'string') {
    c.add(field, `must be one of ${values.join(', ')} (got ${typeName(value)})`);
    return def;
  }
  if (!values.includes(value)) {
    c.add(field, `must be one of ${values.map((v) => `"${v}"`).join(', ')} (got "${value}")`);
    return def;
  }
  return value;
}

function asStringArray(c, value, field, { def = [], maxItems = 64, itemPattern = null, itemHint = null, minItems = 0 } = {}) {
  if (value === undefined || value === null) return def.slice();
  if (!Array.isArray(value)) {
    c.add(field, `must be an array of strings (got ${typeName(value)})`);
    return def.slice();
  }
  if (value.length < minItems) {
    c.add(field, `must contain at least ${minItems} item(s)`);
    return def.slice();
  }
  const out = [];
  value.slice(0, maxItems).forEach((item, index) => {
    const itemField = `${field}[${index}]`;
    if (typeof item !== 'string') {
      c.add(itemField, `must be a string (got ${typeName(item)})`);
      return;
    }
    const text = item.trim();
    if (text === '') {
      c.add(itemField, 'must not be empty');
      return;
    }
    if (itemPattern && !itemPattern.test(text)) {
      c.add(itemField, `must match ${itemHint ?? String(itemPattern)} (got ${JSON.stringify(text)})`);
      return;
    }
    out.push(text);
  });
  if (value.length > maxItems) c.add(field, `must contain at most ${maxItems} item(s)`);
  return out;
}

function asIp(c, value, field) {
  const text = asString(c, value, field, { required: true, maxLength: 64 });
  if (text === undefined) return undefined;
  const family = net.isIP(text);
  if (family === 0) {
    c.add(field, `must be an IPv4 or IPv6 address (got "${text}")`);
    return undefined;
  }
  return text;
}

function asIpList(c, value, field, def = []) {
  if (value === undefined || value === null) return def.slice();
  if (!Array.isArray(value)) {
    c.add(field, `must be an array of IPv4/IPv6 strings (got ${typeName(value)})`);
    return def.slice();
  }
  const out = [];
  value.slice(0, 128).forEach((item, index) => {
    const ip = asIp(c, item, `${field}[${index}]`);
    if (ip !== undefined && !out.includes(ip)) out.push(ip);
  });
  if (value.length > 128) c.add(field, 'must contain at most 128 addresses');
  return out;
}

function asTimeOfDay(c, value, field, def) {
  const text = asString(c, value, field, { def, maxLength: 5 });
  if (text === undefined) return def;
  if (!TIME_OF_DAY_PATTERN.test(text)) {
    c.add(field, `must be a 24-hour time "HH:MM" (got "${text}")`);
    return def;
  }
  return text;
}

function asTimezone(c, value, field, def) {
  if (value === undefined || value === null) return def;
  const text = asString(c, value, field, { maxLength: 64 });
  if (text === undefined) return def;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: text }).format(new Date(0));
  } catch {
    c.add(field, `must be a valid IANA time zone such as "UTC" or "Asia/Katmandu" (got "${text}")`);
    return def;
  }
  return text;
}

function asHttpUrl(c, value, field, { required = false } = {}) {
  const text = asString(c, value, field, { required, maxLength: 2048 });
  if (text === undefined) return undefined;
  let url;
  try {
    url = new URL(text);
  } catch {
    c.add(field, `must be an absolute http(s) URL (got "${text}")`);
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    c.add(field, `must use http or https (got "${url.protocol}")`);
    return undefined;
  }
  if (!url.hostname) {
    c.add(field, 'must include a hostname');
    return undefined;
  }
  return text;
}

function asProjectPath(c, value, field, fallback) {
  const candidate = typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback;
  if (typeof candidate !== 'string' || candidate === '') {
    c.add(field, 'must be a non-empty path');
    return projectRoot();
  }
  if (containsTraversalSegment(candidate)) {
    c.add(field, `must not contain ".." path segments (got "${candidate}")`);
    return projectRoot();
  }
  return path.isAbsolute(candidate) ? path.resolve(candidate) : fromRoot(candidate);
}

function asSeed(c, value, field) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      c.add(field, 'must be a finite number or a non-empty string');
      return null;
    }
    return String(value);
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (text === '') {
      c.add(field, 'must be a non-empty string, or omit it so the session store assigns one');
      return null;
    }
    if (text.length > 256) {
      c.add(field, 'must be at most 256 characters');
      return text.slice(0, 256);
    }
    return text;
  }
  c.add(field, `must be a string or a number (got ${typeName(value)})`);
  return null;
}

// -------------------------------------------------------------------------------------------------
// ${ENV:NAME} interpolation
// -------------------------------------------------------------------------------------------------

/**
 * Resolve every `${ENV:NAME}` placeholder in a JSON value (deep clone, input is never mutated).
 *
 * @param {unknown} input
 * @param {{ env?: Record<string, string|undefined>, envDefaults?: Record<string, unknown>, field?: string }} [options]
 * @returns {{ value: unknown, used: Array<{name: string, source: 'env'|'default', field: string}>, issues: Array<{field: string, message: string}> }}
 */
export function interpolateEnv(input, { env = process.env, envDefaults = {}, field = '' } = {}) {
  const used = [];
  const issues = [];
  const seen = new WeakSet();

  const replaceString = (text, at) => {
    if (!text.includes('${ENV:')) return text;
    return text.replace(ENV_PLACEHOLDER_PATTERN, (match, name) => {
      const fromEnv = env?.[name];
      if (fromEnv !== undefined && fromEnv !== null && String(fromEnv) !== '') {
        used.push({ name, source: 'env', field: at });
        return String(fromEnv);
      }
      const fromDefaults = isPlainObject(envDefaults) ? envDefaults[name] : undefined;
      if (fromDefaults !== undefined && fromDefaults !== null && String(fromDefaults) !== '') {
        used.push({ name, source: 'default', field: at });
        return String(fromDefaults);
      }
      issues.push({
        field: at || '<root>',
        message: `environment variable ${name} is not set (referenced as ${match}); export ${name} or add {"${name}": "<placeholder>"} to envDefaults`,
      });
      return match;
    });
  };

  const walk = (value, at) => {
    if (typeof value === 'string') return replaceString(value, at);
    if (Array.isArray(value)) return value.map((item, index) => walk(item, `${at}[${index}]`));
    if (isPlainObject(value)) {
      if (seen.has(value)) return value;
      seen.add(value);
      const out = {};
      for (const [key, item] of Object.entries(value)) out[key] = walk(item, fieldPath(at, key));
      return out;
    }
    return value;
  };

  return { value: walk(input, field), used, issues };
}

// -------------------------------------------------------------------------------------------------
// section validators
// -------------------------------------------------------------------------------------------------

function validateLog(c, raw) {
  const obj = asObject(c, raw, 'log', { keys: Object.keys(DEFAULT_LOG) }) ?? {};
  return {
    dir: asProjectPath(c, obj.dir, 'log.dir', DEFAULT_LOG.dir),
    level: asEnum(c, obj.level, 'log.level', LOG_LEVELS, DEFAULT_LOG.level),
    maxBytes: asInt(c, obj.maxBytes, 'log.maxBytes', { min: 1024, max: 1073741824, def: DEFAULT_LOG.maxBytes }),
    maxFiles: asInt(c, obj.maxFiles, 'log.maxFiles', { min: 1, max: 50, def: DEFAULT_LOG.maxFiles }),
    console: asBool(c, obj.console, 'log.console', DEFAULT_LOG.console),
  };
}

function validateOutput(c, raw) {
  const obj = asObject(c, raw, 'output', { keys: Object.keys(DEFAULT_OUTPUT) }) ?? {};
  let formats = asStringArray(c, obj.formats, 'output.formats', {
    def: [...DEFAULT_OUTPUT.formats],
    maxItems: OUTPUT_FORMATS.length,
  });
  const filtered = formats.filter((format) => {
    if (OUTPUT_FORMATS.includes(format)) return true;
    c.add('output.formats', `unsupported format "${format}" (allowed: ${OUTPUT_FORMATS.join(', ')})`);
    return false;
  });
  if (filtered.length === 0) {
    c.add('output.formats', `must contain at least one of ${OUTPUT_FORMATS.join(', ')}`);
    formats = [...DEFAULT_OUTPUT.formats];
  } else {
    formats = filtered;
  }
  return {
    dir: asProjectPath(c, obj.dir, 'output.dir', DEFAULT_OUTPUT.dir),
    formats,
    manifest: asBool(c, obj.manifest, 'output.manifest', DEFAULT_OUTPUT.manifest),
  };
}

function validateEvidence(c, raw) {
  const obj = asObject(c, raw, 'evidence', { keys: Object.keys(DEFAULT_EVIDENCE) }) ?? {};
  return {
    dir: asProjectPath(c, obj.dir, 'evidence.dir', DEFAULT_EVIDENCE.dir),
    screenshots: asBool(c, obj.screenshots, 'evidence.screenshots', DEFAULT_EVIDENCE.screenshots),
    html: asBool(c, obj.html, 'evidence.html', DEFAULT_EVIDENCE.html),
    retainDays: asInt(c, obj.retainDays, 'evidence.retainDays', { min: 0, max: 3650, def: DEFAULT_EVIDENCE.retainDays }),
  };
}

function validateBrowser(c, raw) {
  const obj = asObject(c, raw, 'browser', { keys: Object.keys(DEFAULT_BROWSER) }) ?? {};
  const viewportRaw = asObject(c, obj.viewport, 'browser.viewport', { keys: ['width', 'height'] }) ?? {};
  return {
    headless: asBool(c, obj.headless, 'browser.headless', DEFAULT_BROWSER.headless),
    slowMo: asNumber(c, obj.slowMo, 'browser.slowMo', { min: 0, max: 10000, def: DEFAULT_BROWSER.slowMo }),
    timeoutMs: asInt(c, obj.timeoutMs, 'browser.timeoutMs', { min: 1000, max: 600000, def: DEFAULT_BROWSER.timeoutMs }),
    channel: asString(c, obj.channel, 'browser.channel', { def: null, maxLength: 32 }),
    args: asStringArray(c, obj.args, 'browser.args', { def: [], maxItems: 64 }),
    viewport: {
      width: asInt(c, viewportRaw.width, 'browser.viewport.width', { min: 320, max: 7680, def: DEFAULT_BROWSER.viewport.width }),
      height: asInt(c, viewportRaw.height, 'browser.viewport.height', { min: 240, max: 4320, def: DEFAULT_BROWSER.viewport.height }),
    },
  };
}

function validateAuth(c, raw) {
  const obj = asObject(c, raw, 'auth', { keys: Object.keys(DEFAULT_AUTH) }) ?? {};
  const cookiesImportFile = obj.cookiesImportFile === null || obj.cookiesImportFile === undefined
    ? null
    : asProjectPath(c, obj.cookiesImportFile, 'auth.cookiesImportFile', '');
  return {
    detectCookie: asString(c, obj.detectCookie, 'auth.detectCookie', {
      def: DEFAULT_AUTH.detectCookie,
      maxLength: 64,
      pattern: /^[A-Za-z0-9_.-]+$/,
      patternHint: 'a cookie name (letters, digits, underscore, dot, dash)',
    }),
    loginTimeoutMs: asInt(c, obj.loginTimeoutMs, 'auth.loginTimeoutMs', { min: 10000, max: 3600000, def: DEFAULT_AUTH.loginTimeoutMs }),
    exportStorageState: asBool(c, obj.exportStorageState, 'auth.exportStorageState', DEFAULT_AUTH.exportStorageState),
    cookiesImportFile,
  };
}

function validateBackoff(c, raw, field, defaults) {
  const keys = ['baseMs', 'factor', 'maxMs', 'maxRetries'];
  const obj = asObject(c, raw, field, { keys }) ?? {};
  const base = asInt(c, obj.baseMs, `${field}.baseMs`, { min: 100, max: 3600000, def: defaults.baseMs });
  const max = asInt(c, obj.maxMs, `${field}.maxMs`, { min: base, max: 86400000, def: Math.max(base, defaults.maxMs) });
  if (max < base) c.add(`${field}.maxMs`, `must be >= ${field}.baseMs (${base}) (got ${max})`);
  const factor = asNumber(c, obj.factor, `${field}.factor`, { min: 1.01, max: 10, def: defaults.factor });
  return {
    baseMs: base,
    factor,
    maxMs: max,
    maxRetries: asInt(c, obj.maxRetries, `${field}.maxRetries`, { min: 0, max: 100, def: defaults.maxRetries }),
  };
}

function validateWarmup(c, raw) {
  const obj = asObject(c, raw, 'warmup', { keys: Object.keys(DEFAULT_WARMUP) }) ?? {};
  let accountCreatedAt = null;
  if (obj.accountCreatedAt !== undefined && obj.accountCreatedAt !== null) {
    const text = asString(c, obj.accountCreatedAt, 'warmup.accountCreatedAt', { maxLength: 64 });
    if (text !== undefined && text !== null) {
      const parsed = Date.parse(text);
      if (!Number.isFinite(parsed)) {
        c.add('warmup.accountCreatedAt', `must be an ISO date such as "2026-01-15T00:00:00Z" (got ${JSON.stringify(text)})`);
      } else {
        accountCreatedAt = new Date(parsed).toISOString();
      }
    }
  }
  return {
    enabled: asBool(c, obj.enabled, 'warmup.enabled', DEFAULT_WARMUP.enabled),
    accountCreatedAt,
    warmupDays: asInt(c, obj.warmupDays, 'warmup.warmupDays', { min: 1, max: 365, def: DEFAULT_WARMUP.warmupDays }),
    minBudgetFactor: asNumber(c, obj.minBudgetFactor, 'warmup.minBudgetFactor', {
      min: 0.01,
      max: 1,
      def: DEFAULT_WARMUP.minBudgetFactor,
    }),
    challengeDecay: asNumber(c, obj.challengeDecay, 'warmup.challengeDecay', {
      min: 0.05,
      max: 1,
      def: DEFAULT_WARMUP.challengeDecay,
    }),
    recoveryPerDay: asNumber(c, obj.recoveryPerDay, 'warmup.recoveryPerDay', {
      min: 0,
      max: 1,
      def: DEFAULT_WARMUP.recoveryPerDay,
    }),
  };
}

function validateSchedule(c, raw) {
  const obj = asObject(c, raw, 'schedule', { keys: Object.keys(DEFAULT_SCHEDULE) }) ?? {};
  const enabled = asBool(c, obj.enabled, 'schedule.enabled', DEFAULT_SCHEDULE.enabled);
  const activeStart = asTimeOfDay(c, obj.activeStart, 'schedule.activeStart', DEFAULT_SCHEDULE.activeStart);
  const activeEnd = asTimeOfDay(c, obj.activeEnd, 'schedule.activeEnd', DEFAULT_SCHEDULE.activeEnd);
  if (enabled && activeStart === activeEnd) {
    c.add('schedule.activeEnd', `must differ from schedule.activeStart when the schedule is enabled (both are "${activeStart}")`);
  }
  const sessionMinMinutes = asInt(c, obj.sessionMinMinutes, 'schedule.sessionMinMinutes', {
    min: 5,
    max: 1440,
    def: DEFAULT_SCHEDULE.sessionMinMinutes,
  });
  const sessionMaxMinutes = asInt(c, obj.sessionMaxMinutes, 'schedule.sessionMaxMinutes', {
    min: sessionMinMinutes,
    max: 1440,
    def: Math.max(sessionMinMinutes, DEFAULT_SCHEDULE.sessionMaxMinutes),
  });
  if (sessionMaxMinutes < sessionMinMinutes) {
    c.add('schedule.sessionMaxMinutes', `must be >= schedule.sessionMinMinutes (${sessionMinMinutes}) (got ${sessionMaxMinutes})`);
  }
  const idleBrowseMinMs = asInt(c, obj.idleBrowseMinMs, 'schedule.idleBrowseMinMs', {
    min: 1000,
    max: 3600000,
    def: DEFAULT_SCHEDULE.idleBrowseMinMs,
  });
  const idleBrowseMaxMs = asInt(c, obj.idleBrowseMaxMs, 'schedule.idleBrowseMaxMs', {
    min: idleBrowseMinMs,
    max: 3600000,
    def: Math.max(idleBrowseMinMs, DEFAULT_SCHEDULE.idleBrowseMaxMs),
  });
  if (idleBrowseMaxMs < idleBrowseMinMs) {
    c.add('schedule.idleBrowseMaxMs', `must be >= schedule.idleBrowseMinMs (${idleBrowseMinMs}) (got ${idleBrowseMaxMs})`);
  }
  return {
    enabled,
    activeStart,
    activeEnd,
    timezone: asTimezone(c, obj.timezone, 'schedule.timezone', DEFAULT_SCHEDULE.timezone),
    sessionMinMinutes,
    sessionMaxMinutes,
    idleBrowseProbability: asNumber(c, obj.idleBrowseProbability, 'schedule.idleBrowseProbability', {
      min: 0,
      max: 1,
      def: DEFAULT_SCHEDULE.idleBrowseProbability,
    }),
    idleBrowseMinMs,
    idleBrowseMaxMs,
    scrollProbability: asNumber(c, obj.scrollProbability, 'schedule.scrollProbability', {
      min: 0,
      max: 1,
      def: DEFAULT_SCHEDULE.scrollProbability,
    }),
  };
}

function validateProxyHealth(c, raw) {
  const obj = asObject(c, raw, 'proxyHealth', { keys: Object.keys(DEFAULT_PROXY_HEALTH) }) ?? {};
  const probeUrl = asHttpUrl(c, obj.probeUrl, 'proxyHealth.probeUrl');
  return {
    enabled: asBool(c, obj.enabled, 'proxyHealth.enabled', DEFAULT_PROXY_HEALTH.enabled),
    probeUrl: probeUrl ?? DEFAULT_PROXY_HEALTH.probeUrl,
    timeoutMs: asInt(c, obj.timeoutMs, 'proxyHealth.timeoutMs', {
      min: 1000,
      max: 120000,
      def: DEFAULT_PROXY_HEALTH.timeoutMs,
    }),
    minScore: asNumber(c, obj.minScore, 'proxyHealth.minScore', {
      min: 0,
      max: 1,
      def: DEFAULT_PROXY_HEALTH.minScore,
    }),
    retainDays: asInt(c, obj.retainDays, 'proxyHealth.retainDays', {
      min: 1,
      max: 365,
      def: DEFAULT_PROXY_HEALTH.retainDays,
    }),
  };
}

function validateDaemon(c, raw) {
  const obj = asObject(c, raw, 'daemon', { keys: Object.keys(DEFAULT_DAEMON) }) ?? {};
  const heartbeatIntervalMs = asInt(c, obj.heartbeatIntervalMs, 'daemon.heartbeatIntervalMs', {
    min: 1000,
    max: 600000,
    def: DEFAULT_DAEMON.heartbeatIntervalMs,
  });
  const watchdogStaleMs = asInt(c, obj.watchdogStaleMs, 'daemon.watchdogStaleMs', {
    min: heartbeatIntervalMs + 1,
    max: 86400000,
    def: Math.max(DEFAULT_DAEMON.watchdogStaleMs, heartbeatIntervalMs + 1),
  });
  if (watchdogStaleMs <= heartbeatIntervalMs) {
    c.add('daemon.watchdogStaleMs', `must be greater than daemon.heartbeatIntervalMs (${heartbeatIntervalMs}) (got ${watchdogStaleMs})`);
  }
  return {
    enabled: asBool(c, obj.enabled, 'daemon.enabled', DEFAULT_DAEMON.enabled),
    cycleDelayMs: asInt(c, obj.cycleDelayMs, 'daemon.cycleDelayMs', { min: 1000, max: 86400000, def: DEFAULT_DAEMON.cycleDelayMs }),
    heartbeatIntervalMs,
    watchdogStaleMs,
    maxCycles: asInt(c, obj.maxCycles, 'daemon.maxCycles', { min: 0, max: 1000000, def: DEFAULT_DAEMON.maxCycles }),
    cooldownMs: asInt(c, obj.cooldownMs, 'daemon.cooldownMs', { min: 1000, max: 86400000, def: DEFAULT_DAEMON.cooldownMs }),
    rotateOnUnhealthy: asBool(c, obj.rotateOnUnhealthy, 'daemon.rotateOnUnhealthy', DEFAULT_DAEMON.rotateOnUnhealthy),
    crashBackoff: validateBackoff(c, obj.crashBackoff, 'daemon.crashBackoff', DEFAULT_CRASH_BACKOFF),
    challengeBackoff: validateBackoff(c, obj.challengeBackoff, 'daemon.challengeBackoff', DEFAULT_CHALLENGE_BACKOFF),
  };
}

function validateRateLimit(c, raw, field, base) {
  const obj = asObject(c, raw, field, { keys: RATE_LIMIT_KEYS }) ?? {};
  const minDelay = asInt(c, obj.minActionDelayMs, `${field}.minActionDelayMs`, { min: 0, max: 600000, def: base.minActionDelayMs });
  const maxDelay = asInt(c, obj.maxActionDelayMs, `${field}.maxActionDelayMs`, { min: minDelay, max: 3600000, def: Math.max(minDelay, base.maxActionDelayMs) });
  if (maxDelay < minDelay) {
    c.add(`${field}.maxActionDelayMs`, `must be >= ${field}.minActionDelayMs (${minDelay}) (got ${maxDelay})`);
  }
  const maxActionsPerHour = asInt(c, obj.maxActionsPerHour, `${field}.maxActionsPerHour`, { min: 1, max: 1000000, def: base.maxActionsPerHour });
  const maxActionsPerDay = asInt(c, obj.maxActionsPerDay, `${field}.maxActionsPerDay`, { min: maxActionsPerHour, max: 10000000, def: Math.max(maxActionsPerHour, base.maxActionsPerDay) });
  if (maxActionsPerDay < maxActionsPerHour) {
    c.add(`${field}.maxActionsPerDay`, `must be >= ${field}.maxActionsPerHour (${maxActionsPerHour}) (got ${maxActionsPerDay})`);
  }
  return {
    tokensPerHour: asInt(c, obj.tokensPerHour, `${field}.tokensPerHour`, { min: 1, max: 1000000, def: base.tokensPerHour }),
    burst: asInt(c, obj.burst, `${field}.burst`, { min: 1, max: 1000000, def: base.burst }),
    minActionDelayMs: minDelay,
    maxActionDelayMs: maxDelay,
    perRunBudget: asInt(c, obj.perRunBudget, `${field}.perRunBudget`, { min: 0, max: 10000000, def: base.perRunBudget }),
    maxActionsPerHour,
    maxActionsPerDay,
  };
}

function asWeekdays(c, value, field) {
  const rawDays = Array.isArray(value) ? value : [value];
  const days = [];
  for (const day of rawDays.slice(0, 7)) {
    const normalized = typeof day === 'string' ? day.trim().toUpperCase() : '';
    if (!['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'].includes(normalized)) {
      c.add(field, `entries must be weekday names MON..SUN (got ${JSON.stringify(day)})`);
      continue;
    }
    if (!days.includes(normalized)) days.push(normalized);
  }
  if (days.length === 0) {
    c.add(field, 'must list at least one weekday when present');
    return null;
  }
  return days;
}

function validateQuietHours(c, raw, field, base) {
  const obj = asObject(c, raw, field, { keys: QUIET_HOURS_KEYS }) ?? {};
  const enabled = asBool(c, obj.enabled, `${field}.enabled`, base.enabled);
  const start = asTimeOfDay(c, obj.start, `${field}.start`, base.start);
  const end = asTimeOfDay(c, obj.end, `${field}.end`, base.end);
  if (enabled && start === end) {
    c.add(`${field}.end`, `must differ from ${field}.start when quiet hours are enabled (both are "${start}")`);
  }
  const days = obj.days === undefined || obj.days === null ? null : asWeekdays(c, obj.days, `${field}.days`);
  return {
    enabled,
    start,
    end,
    timezone: asTimezone(c, obj.timezone, `${field}.timezone`, base.timezone),
    days,
  };
}

function validateProxy(c, raw, field) {
  if (raw === undefined || raw === null) return null;
  const obj = asObject(c, raw, field, { keys: PROXY_KEYS });
  if (!obj) return null;
  const server = asString(c, obj.server, `${field}.server`, { required: true, maxLength: 1024 });
  let valid = true;
  if (server !== undefined) {
    let url;
    try {
      url = new URL(server);
    } catch {
      c.add(`${field}.server`, `must be a proxy URL like "http://host:port" or "socks5://host:1080" (got "${server}")`);
      valid = false;
    }
    if (url) {
      const protocol = url.protocol.replace(':', '');
      if (!PROXY_PROTOCOLS.includes(protocol)) {
        c.add(`${field}.server`, `unsupported protocol "${protocol}" (allowed: ${PROXY_PROTOCOLS.join(', ')})`);
        valid = false;
      }
      const port = Number(url.port || '');
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        c.add(`${field}.server`, `must include an explicit port between 1 and 65535 (got "${url.port || ''}")`);
        valid = false;
      }
      if (!url.hostname) {
        c.add(`${field}.server`, 'must include a hostname');
        valid = false;
      }
    }
  }
  const username = asString(c, obj.username, `${field}.username`, { def: null, maxLength: 256 });
  const password = asString(c, obj.password, `${field}.password`, { def: null, maxLength: 512, allowEmpty: false });
  if (typeof password === 'string' && password.includes('${ENV:')) {
    c.add(`${field}.password`, 'still contains an unresolved ${ENV:...} placeholder');
  }
  return {
    server: valid ? server : null,
    username: username ?? null,
    password: password ?? null,
    enabled: asBool(c, obj.enabled, `${field}.enabled`, true),
    label: asString(c, obj.label, `${field}.label`, { def: null, maxLength: 64 }),
    region: asString(c, obj.region, `${field}.region`, { def: null, maxLength: 64 }),
  };
}

function validateProxyPool(c, raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    c.add('proxyPool', `must be an array of proxy objects (got ${typeName(raw)})`);
    return [];
  }
  const out = [];
  const ids = new Set();
  raw.slice(0, 256).forEach((entry, index) => {
    const field = `proxyPool[${index}]`;
    const proxy = validateProxy(c, entry, field);
    if (!proxy) return;
    const id = asString(c, isPlainObject(entry) ? entry.id : undefined, `${field}.id`, {
      def: `proxy-${index + 1}`,
      maxLength: 64,
      pattern: TARGET_ID_PATTERN,
      patternHint: 'letters, digits, dot, dash or underscore',
    });
    if (id !== undefined) {
      if (ids.has(id.toLowerCase())) c.add(`${field}.id`, `duplicate proxy id "${id}"`);
      ids.add(id.toLowerCase());
    }
    out.push({ id: id ?? `proxy-${index + 1}`, ...proxy });
  });
  if (raw.length > 256) c.add('proxyPool', 'must contain at most 256 proxies');
  return out;
}

function validateScreen(c, raw, field) {
  const obj = asObject(c, raw, field, { keys: SCREEN_KEYS }) ?? {};
  return {
    width: asInt(c, obj.width, `${field}.width`, { min: 800, max: 7680, def: DEFAULT_FINGERPRINT.screen.width }),
    height: asInt(c, obj.height, `${field}.height`, { min: 600, max: 4320, def: DEFAULT_FINGERPRINT.screen.height }),
    colorDepth: asInt(c, obj.colorDepth, `${field}.colorDepth`, { allowed: [24, 30, 32], def: DEFAULT_FINGERPRINT.screen.colorDepth }),
    devicePixelRatio: asNumber(c, obj.devicePixelRatio, `${field}.devicePixelRatio`, {
      min: 1,
      max: 4,
      def: DEFAULT_FINGERPRINT.screen.devicePixelRatio,
    }),
  };
}

function validateFingerprint(c, raw, field) {
  const obj = asObject(c, raw, field, { keys: FINGERPRINT_KEYS }) ?? {};
  let userAgent = asString(c, obj.userAgent, `${field}.userAgent`, { def: null, maxLength: 1024 });
  if (userAgent !== null && userAgent !== undefined) {
    if (/headless/i.test(userAgent)) {
      c.add(`${field}.userAgent`, 'must not contain "Headless" (it is the exact token this suite exists to remove)');
      userAgent = null;
    } else if (!/^Mozilla\/5\.0 /.test(userAgent)) {
      c.add(`${field}.userAgent`, 'must be a full browser user agent starting with "Mozilla/5.0 "');
      userAgent = null;
    }
  }
  return {
    gpuProfile: asEnum(c, obj.gpuProfile, `${field}.gpuProfile`, GPU_PROFILES, DEFAULT_FINGERPRINT.gpuProfile),
    seed: asSeed(c, obj.seed, `${field}.seed`),
    canvasNoise: asBool(c, obj.canvasNoise, `${field}.canvasNoise`, DEFAULT_FINGERPRINT.canvasNoise),
    audioNoise: asBool(c, obj.audioNoise, `${field}.audioNoise`, DEFAULT_FINGERPRINT.audioNoise),
    webglMask: asBool(c, obj.webglMask, `${field}.webglMask`, DEFAULT_FINGERPRINT.webglMask),
    webrtcShield: asBool(c, obj.webrtcShield, `${field}.webrtcShield`, DEFAULT_FINGERPRINT.webrtcShield),
    baseHardening: asBool(c, obj.baseHardening, `${field}.baseHardening`, DEFAULT_FINGERPRINT.baseHardening),
    userAgent: userAgent ?? null,
    platform: asEnum(c, obj.platform, `${field}.platform`, PLATFORMS, DEFAULT_FINGERPRINT.platform),
    languages: asStringArray(c, obj.languages, `${field}.languages`, {
      def: [...DEFAULT_FINGERPRINT.languages],
      maxItems: 8,
      minItems: 1,
      itemPattern: LANGUAGE_PATTERN,
      itemHint: 'a BCP-47 language tag such as "en-US"',
    }),
    locale: asString(c, obj.locale, `${field}.locale`, {
      def: DEFAULT_FINGERPRINT.locale,
      maxLength: 35,
      pattern: LANGUAGE_PATTERN,
      patternHint: 'a BCP-47 language tag such as "en-US"',
    }),
    timezone: asTimezone(c, obj.timezone, `${field}.timezone`, DEFAULT_FINGERPRINT.timezone),
    hardwareConcurrency: asInt(c, obj.hardwareConcurrency, `${field}.hardwareConcurrency`, {
      min: 2,
      max: 32,
      def: DEFAULT_FINGERPRINT.hardwareConcurrency,
    }),
    deviceMemory: asInt(c, obj.deviceMemory, `${field}.deviceMemory`, {
      allowed: [2, 4, 8, 16],
      def: DEFAULT_FINGERPRINT.deviceMemory,
    }),
    screen: validateScreen(c, obj.screen, `${field}.screen`),
  };
}

function validateProfiles(c, raw) {
  if (raw === undefined || raw === null) {
    c.add('profiles', 'is required (expected an array with at least one profile)');
    return [];
  }
  if (!Array.isArray(raw)) {
    c.add('profiles', `must be an array (got ${typeName(raw)})`);
    return [];
  }
  if (raw.length === 0) {
    c.add('profiles', 'must contain at least one profile');
    return [];
  }
  const out = [];
  const names = new Set();
  raw.slice(0, 64).forEach((entry, index) => {
    const field = `profiles[${index}]`;
    if (!isPlainObject(entry)) {
      c.add(field, `must be an object (got ${typeName(entry)})`);
      return;
    }
    for (const key of Object.keys(entry)) {
      if (!PROFILE_KEYS.includes(key)) c.add(`${field}.${key}`, `unknown key (allowed: ${PROFILE_KEYS.join(', ')})`);
    }
    const name = asString(c, entry.name, `${field}.name`, {
      required: true,
      maxLength: 64,
      pattern: PROFILE_NAME_PATTERN,
      patternHint: 'letters, digits, dot, dash or underscore, starting with a letter or digit',
    });
    if (name !== undefined) {
      const lowered = name.toLowerCase();
      if (names.has(lowered)) c.add(`${field}.name`, `duplicate profile name "${name}"`);
      names.add(lowered);
    }
    const dirDefault = `profiles/${name ?? `profile-${index + 1}`}`;
    const userDataDir = asProjectPath(c, entry.userDataDir, `${field}.userDataDir`, dirDefault);
    const stateDir = entry.stateDir === undefined || entry.stateDir === null
      ? path.join(userDataDir, '.state')
      : asProjectPath(c, entry.stateDir, `${field}.stateDir`, path.join(userDataDir, '.state'));

    const proxy = validateProxy(c, entry.proxy, `${field}.proxy`);
    const allowedPublicIps = entry.allowedPublicIps === undefined || entry.allowedPublicIps === null
      ? null
      : asIpList(c, entry.allowedPublicIps, `${field}.allowedPublicIps`);
    const rateLimit = entry.rateLimit === undefined || entry.rateLimit === null
      ? null
      : validatePartialRateLimit(c, entry.rateLimit, `${field}.rateLimit`);
    const quietHours = entry.quietHours === undefined || entry.quietHours === null
      ? null
      : validatePartialQuietHours(c, entry.quietHours, `${field}.quietHours`);
    const targets = entry.targets === undefined || entry.targets === null
      ? null
      : asStringArray(c, entry.targets, `${field}.targets`, { def: [], maxItems: 256, itemPattern: TARGET_ID_PATTERN, itemHint: 'a target id' });

    const extensions = asExtensions(c, entry.extensions, `${field}.extensions`);
    const notes = asString(c, entry.notes, `${field}.notes`, { def: null, maxLength: 2000 });

    out.push({
      name,
      enabled: asBool(c, entry.enabled, `${field}.enabled`, true),
      userDataDir,
      stateDir,
      proxy,
      allowedPublicIps,
      rateLimit,
      quietHours,
      targets,
      notes: notes ?? null,
      // Recorded for error messages and for `resolveProfile` (which re-validates merged values).
      index,
      field,
      fingerprint: validateFingerprint(c, entry.fingerprint, `${field}.fingerprint`),
      extensions,
    });
  });
  if (raw.length > 64) c.add('profiles', 'must contain at most 64 profiles');
  return out;
}

function validatePartialRateLimit(c, raw, field) {
  const obj = asObject(c, raw, field, { keys: RATE_LIMIT_KEYS });
  if (!obj) return null;
  const out = {};
  if (obj.tokensPerHour !== undefined) out.tokensPerHour = asInt(c, obj.tokensPerHour, `${field}.tokensPerHour`, { min: 1, max: 1000000 });
  if (obj.burst !== undefined) out.burst = asInt(c, obj.burst, `${field}.burst`, { min: 1, max: 1000000 });
  if (obj.minActionDelayMs !== undefined) out.minActionDelayMs = asInt(c, obj.minActionDelayMs, `${field}.minActionDelayMs`, { min: 0, max: 600000 });
  if (obj.maxActionDelayMs !== undefined) out.maxActionDelayMs = asInt(c, obj.maxActionDelayMs, `${field}.maxActionDelayMs`, { min: 0, max: 3600000 });
  if (obj.perRunBudget !== undefined) out.perRunBudget = asInt(c, obj.perRunBudget, `${field}.perRunBudget`, { min: 0, max: 10000000 });
  if (obj.maxActionsPerHour !== undefined) out.maxActionsPerHour = asInt(c, obj.maxActionsPerHour, `${field}.maxActionsPerHour`, { min: 1, max: 1000000 });
  if (obj.maxActionsPerDay !== undefined) out.maxActionsPerDay = asInt(c, obj.maxActionsPerDay, `${field}.maxActionsPerDay`, { min: 1, max: 10000000 });
  return out;
}

function validatePartialQuietHours(c, raw, field) {
  const obj = asObject(c, raw, field, { keys: QUIET_HOURS_KEYS });
  if (!obj) return null;
  const out = {};
  if (obj.enabled !== undefined) out.enabled = asBool(c, obj.enabled, `${field}.enabled`, false);
  if (obj.start !== undefined) out.start = asTimeOfDay(c, obj.start, `${field}.start`, DEFAULT_QUIET_HOURS.start);
  if (obj.end !== undefined) out.end = asTimeOfDay(c, obj.end, `${field}.end`, DEFAULT_QUIET_HOURS.end);
  if (obj.timezone !== undefined) out.timezone = asTimezone(c, obj.timezone, `${field}.timezone`, DEFAULT_QUIET_HOURS.timezone);
  if (obj.days !== undefined && obj.days !== null) out.days = asWeekdays(c, obj.days, `${field}.days`);
  return out;
}

function validateTargets(c, raw, profiles) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    c.add('targets', `must be an array of scrape targets (got ${typeName(raw)})`);
    return [];
  }
  const profileNames = new Set(profiles.map((profile) => (profile.name ?? '').toLowerCase()).filter(Boolean));
  const out = [];
  const ids = new Set();
  raw.slice(0, 512).forEach((entry, index) => {
    const field = `targets[${index}]`;
    if (!isPlainObject(entry)) {
      c.add(field, `must be an object (got ${typeName(entry)})`);
      return;
    }
    for (const key of Object.keys(entry)) {
      if (!TARGET_KEYS.includes(key)) c.add(`${field}.${key}`, `unknown key (allowed: ${TARGET_KEYS.join(', ')})`);
    }
    const id = asString(c, entry.id, `${field}.id`, {
      required: true,
      maxLength: 64,
      pattern: TARGET_ID_PATTERN,
      patternHint: 'letters, digits, dot, dash or underscore',
    });
    if (id !== undefined) {
      if (ids.has(id.toLowerCase())) c.add(`${field}.id`, `duplicate target id "${id}"`);
      ids.add(id.toLowerCase());
    }
    let applying = null;
    if (entry.profiles !== undefined && entry.profiles !== null) {
      applying = asStringArray(c, entry.profiles, `${field}.profiles`, {
        def: [],
        maxItems: 64,
        itemPattern: PROFILE_NAME_PATTERN,
        itemHint: 'a configured profile name',
      });
      for (const name of applying) {
        if (!profileNames.has(name.toLowerCase())) {
          c.add(`${field}.profiles`, `references unknown profile "${name}" (configured: ${[...profileNames].join(', ') || 'none'})`);
        }
      }
      if (applying.length === 0) applying = null;
    }
    out.push({
      id,
      kind: asEnum(c, entry.kind, `${field}.kind`, TARGET_KINDS, 'profile'),
      url: asHttpUrl(c, entry.url, `${field}.url`, { required: true }),
      label: asString(c, entry.label, `${field}.label`, { def: null, maxLength: 200 }),
      enabled: asBool(c, entry.enabled, `${field}.enabled`, true),
      incremental: asBool(c, entry.incremental, `${field}.incremental`, true),
      maxItems: asInt(c, entry.maxItems, `${field}.maxItems`, { min: 1, max: 100000, def: 500 }),
      maxScrolls: asInt(c, entry.maxScrolls, `${field}.maxScrolls`, { min: 0, max: 1000, def: 40 }),
      includeMedia: asBool(c, entry.includeMedia, `${field}.includeMedia`, true),
      profiles: applying,
      index,
      extensions: asExtensions(c, entry.extensions, `${field}.extensions`),
    });
  });
  if (raw.length > 512) c.add('targets', 'must contain at most 512 targets');
  return out;
}

function asExtensions(c, value, field) {
  if (value === undefined || value === null) return {};
  const obj = asObject(c, value, field);
  return obj ? obj : {};
}

function asEnvDefaults(c, value) {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) {
    c.add('envDefaults', `must be an object mapping environment variable names to default strings (got ${typeName(value)})`);
    return {};
  }
  const out = {};
  for (const [name, item] of Object.entries(value)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      c.add(`envDefaults.${name}`, 'must be a valid environment variable name (letters, digits, underscore)');
      continue;
    }
    if (typeof item !== 'string') {
      c.add(`envDefaults.${name}`, `must be a string (got ${typeName(item)})`);
      continue;
    }
    out[name] = item;
  }
  return out;
}

function asBaseUrl(c, value, field, def) {
  const text = asHttpUrl(c, value, field);
  if (text === undefined) return def;
  return text.replace(/\/+$/, '');
}

function asGraphqlPathPrefix(c, value, field) {
  const text = asString(c, value, field, { def: '/api/graphql', maxLength: 256 });
  if (text === undefined) return '/api/graphql';
  if (!text.startsWith('/')) {
    c.add(field, `must start with "/" (got "${text}")`);
    return '/api/graphql';
  }
  return text;
}

// -------------------------------------------------------------------------------------------------
// public API
// -------------------------------------------------------------------------------------------------

/**
 * Validate an already-parsed config object and fill in defaults.
 * @param {unknown} raw
 * @param {{ source?: string, envUsed?: Array<{name: string, source: 'env'|'default', field: string}> }} [options]
 * @returns {object} validated config
 */
export function validateConfig(raw, { source = '<memory>', envUsed = [] } = {}) {
  if (!isPlainObject(raw)) {
    throw new ConfigError(`invalid configuration in ${source}: must be a JSON object (got ${typeName(raw)})`, {
      code: 'CONFIG_INVALID',
      field: '<root>',
      issues: [{ field: '<root>', message: `must be a JSON object (got ${typeName(raw)})` }],
    });
  }

  const c = new Collector();
  for (const key of Object.keys(raw)) {
    if (!TOP_KEYS.includes(key)) {
      c.add(key, `unknown key (allowed: ${TOP_KEYS.join(', ')})`);
    }
  }

  const version = asInt(c, raw.version, 'version', { min: 1, max: 99, def: 1 });
  const baseUrl = asBaseUrl(c, raw.baseUrl, 'baseUrl', 'https://www.facebook.com');
  const graphqlPathPrefix = asGraphqlPathPrefix(c, raw.graphqlPathPrefix, 'graphqlPathPrefix');
  const log = validateLog(c, raw.log);
  const output = validateOutput(c, raw.output);
  const evidence = validateEvidence(c, raw.evidence);
  const browser = validateBrowser(c, raw.browser);
  const auth = validateAuth(c, raw.auth);
  const daemon = validateDaemon(c, raw.daemon);
  const warmup = validateWarmup(c, raw.warmup);
  const schedule = validateSchedule(c, raw.schedule);
  const proxyHealth = validateProxyHealth(c, raw.proxyHealth);
  const allowedPublicIps = asIpList(c, raw.allowedPublicIps, 'allowedPublicIps', []);
  const proxyPool = validateProxyPool(c, raw.proxyPool);
  const rateLimit = validateRateLimit(c, raw.rateLimit, 'rateLimit', DEFAULT_RATE_LIMIT);
  const quietHours = validateQuietHours(c, raw.quietHours, 'quietHours', DEFAULT_QUIET_HOURS);
  const profiles = validateProfiles(c, raw.profiles);
  const targets = validateTargets(c, raw.targets, profiles);
  const extensions = asExtensions(c, raw.extensions, 'extensions');
  const envDefaults = asEnvDefaults(c, raw.envDefaults);

  if (c.failed) throw buildConfigError(c, source);

  const warnings = [];
  for (const entry of envUsed) {
    if (entry.source === 'default') {
      warnings.push(`${entry.name} resolved from envDefaults for ${entry.field}: export the real value in the environment before a live run`);
    }
  }

  return {
    version,
    baseUrl,
    graphqlPathPrefix,
    log,
    output,
    evidence,
    browser,
    auth,
    daemon,
    warmup,
    schedule,
    proxyHealth,
    allowedPublicIps,
    proxyPool,
    rateLimit,
    quietHours,
    profiles,
    targets,
    extensions,
    envDefaults,
    meta: {
      source,
      loadedAt: new Date().toISOString(),
      env: envUsed.map((entry) => ({ name: entry.name, source: entry.source, field: entry.field })),
      warnings,
    },
  };
}

/**
 * Resolve which config file to use.
 *
 * Order: explicit argument -> `$FB_SCRAPER_CONFIG` -> `<root>/config.json` -> `<root>/config.example.json`.
 * The example fallback keeps `npm run stealth:check` runnable on a fresh clone; the CLI warns loudly.
 *
 * @param {string|undefined|null} explicit
 * @param {{ env?: Record<string, string|undefined>, root?: string }} [options]
 * @returns {string} absolute path
 */
export function resolveConfigPath(explicit, { env = process.env, root = projectRoot() } = {}) {
  const requested = (typeof explicit === 'string' && explicit.trim() !== '' ? explicit.trim() : null)
    ?? (typeof env?.FB_SCRAPER_CONFIG === 'string' && env.FB_SCRAPER_CONFIG.trim() !== '' ? env.FB_SCRAPER_CONFIG.trim() : null);
  if (requested) {
    if (path.isAbsolute(requested)) return path.resolve(requested);
    const fromCwd = path.resolve(process.cwd(), requested);
    if (pathExists(fromCwd)) return fromCwd;
    return path.resolve(root, requested);
  }
  const primary = path.join(root, 'config.json');
  if (pathExists(primary)) return primary;
  const example = path.join(root, 'config.example.json');
  if (pathExists(example)) return example;
  throw new ConfigError(
    `no configuration found: create ${primary} (copy ${example} and edit it), or pass --config <path>, or set FB_SCRAPER_CONFIG`,
    {
      code: 'CONFIG_NOT_FOUND',
      field: '<file>',
      issues: [{ field: '<file>', message: 'no config.json and no config.example.json' }],
    },
  );
}

/**
 * Load, interpolate and validate a configuration file.
 * @param {string} [configPath] absolute or root/cwd relative; omitted = {@link resolveConfigPath}
 * @param {{ env?: Record<string, string|undefined> }} [options]
 * @returns {object} validated config (see the module contract)
 */
export function loadConfig(configPath, { env = process.env } = {}) {
  const source = resolveConfigPath(configPath, { env });
  let raw;
  try {
    raw = readJsonFile(source);
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new ConfigError(`config file not found: ${source}`, {
        code: 'CONFIG_NOT_FOUND',
        field: '<file>',
        issues: [{ field: '<file>', message: `file not found: ${source}` }],
        cause: err,
      });
    }
    throw new ConfigError(`cannot read config ${source}: ${err.message}`, {
      code: 'CONFIG_UNREADABLE',
      field: '<file>',
      issues: [{ field: '<file>', message: err.message }],
      cause: err,
    });
  }
  if (!isPlainObject(raw)) {
    throw new ConfigError(`invalid configuration in ${source}: must be a JSON object (got ${typeName(raw)})`, {
      code: 'CONFIG_INVALID',
      field: '<root>',
      issues: [{ field: '<root>', message: `must be a JSON object (got ${typeName(raw)})` }],
    });
  }

  const envDefaults = isPlainObject(raw.envDefaults) ? raw.envDefaults : {};
  const { value: interpolated, used, issues } = interpolateEnv(raw, { env, envDefaults });

  if (issues.length > 0) {
    const shown = issues.slice(0, 10).map((issue) => `  - ${issue.field}: ${issue.message}`);
    throw new ConfigError(
      `invalid configuration in ${source}: ${issues.length} unresolved environment placeholder(s)\n${shown.join('\n')}`,
      { code: 'CONFIG_ENV_UNRESOLVED', field: issues[0].field, issues },
    );
  }

  return validateConfig(interpolated, { source, envUsed: used });
}

/**
 * Merge a partial rate-limit override over a base and validate the result.
 * @param {object} base
 * @param {object|null} override
 * @param {string} [field]
 * @returns {object}
 */
export function mergeRateLimit(base = DEFAULT_RATE_LIMIT, override = null, field = 'rateLimit') {
  const merged = { ...DEFAULT_RATE_LIMIT, ...base, ...(override ?? {}) };
  const c = new Collector();
  const validated = validateRateLimit(c, merged, field, DEFAULT_RATE_LIMIT);
  if (c.failed) throw buildConfigError(c, field);
  return validated;
}

/**
 * Effective (merged) view of one profile: global defaults, profile overrides, absolute paths and
 * derived state-file locations that the session store, checkpoint store and daemon share.
 *
 * @param {object} config validated config
 * @param {string} profileName
 * @returns {object}
 */
export function resolveProfile(config, profileName) {
  const profiles = Array.isArray(config?.profiles) ? config.profiles : [];
  const profile = profiles.find((entry) => entry.name === profileName);
  if (!profile) {
    const available = profiles.map((entry) => entry.name).join(', ') || '(none)';
    throw new ConfigError(
      `profile "${profileName}" is not defined (available profiles: ${available})`,
      {
        code: 'CONFIG_PROFILE_NOT_FOUND',
        field: 'profiles',
        issues: [{ field: 'profiles', message: `no profile named "${profileName}" (available: ${available})` }],
      },
    );
  }

  const rateLimit = mergeRateLimit(config.rateLimit, profile.rateLimit, `${profile.field}.rateLimit`);
  const quietHours = {
    ...DEFAULT_QUIET_HOURS,
    ...config.quietHours,
    ...(profile.quietHours ?? {}),
  };
  if (quietHours.enabled && quietHours.start === quietHours.end) {
    throw new ConfigError(
      `invalid quiet hours for profile "${profile.name}": start and end are both ${quietHours.start}`,
      {
        code: 'CONFIG_INVALID',
        field: `${profile.field}.quietHours`,
        issues: [{ field: `${profile.field}.quietHours`, message: 'start and end must differ when quiet hours are enabled' }],
      },
    );
  }

  const allowedPublicIps = profile.allowedPublicIps ?? config.allowedPublicIps;
  const targets = (config.targets ?? []).filter((target) => {
    if (!target.enabled) return false;
    if (profile.targets && profile.targets.length > 0) return profile.targets.includes(target.id);
    return !target.profiles || target.profiles.includes(profile.name);
  });

  const stateDir = profile.stateDir;
  return {
    name: profile.name,
    enabled: profile.enabled,
    userDataDir: profile.userDataDir,
    stateDir,
    proxy: profile.proxy,
    allowedPublicIps,
    rateLimit,
    quietHours,
    targets,
    fingerprint: profile.fingerprint,
    index: profile.index,
    notes: profile.notes,
    extensions: profile.extensions,
    browser: config.browser,
    auth: { ...config.auth, storageStatePath: path.join(stateDir, 'storage-state.json') },
    log: config.log,
    output: config.output,
    evidence: config.evidence,
    daemon: config.daemon,
    warmup: config.warmup,
    schedule: config.schedule,
    proxyHealth: config.proxyHealth,
    baseUrl: config.baseUrl,
    graphqlPathPrefix: config.graphqlPathPrefix,
    // Shared state locations (C10/C11): every component writes here, nowhere else.
    sessionsFile: path.join(stateDir, 'sessions.json'),
    checkpointDir: path.join(stateDir, 'checkpoints'),
    heartbeatFile: path.join(stateDir, 'heartbeat.json'),
    healthFile: path.join(stateDir, 'health.json'),
    trustFile: path.join(stateDir, 'trust.json'),
    riskLedgerFile: path.join(stateDir, 'risk-ledger.json'),
    proxyHealthFile: path.join(stateDir, 'proxy-health.json'),
  };
}

// -------------------------------------------------------------------------------------------------
// redaction
// -------------------------------------------------------------------------------------------------

const SECRET_KEYS = new Set(
  [
    'password',
    'passwd',
    'pass',
    'pwd',
    'secret',
    'clientsecret',
    'token',
    'accesstoken',
    'refreshtoken',
    'idtoken',
    'apiKey',
    'authorization',
    'cookie',
    'cookies',
    'cookieJar',
    'setcookie',
    'storageState',
    'privateKey',
    'csrfToken',
    'fb_dtsg',
    'c_user',
    'datr',
    'xs',
    'envDefaults',
  ].map((key) => key.toLowerCase().replace(/[^a-z0-9]/g, '')),
);

/** Key suffixes that always mean "secret", after normalization (`proxyPassword` -> `password`). */
const SECRET_SUFFIXES = Object.freeze([
  'password',
  'passwd',
  'passphrase',
  'secret',
  'apikey',
  'token',
  'privatekey',
  'credential',
  'credentials',
]);

/**
 * True when a key holds a secret and its value must never be logged or exported.
 *
 * Matches exactly (`password`, `token`, `cookies`, `storageState`, `c_user`, ...) and by suffix so
 * shapes like `proxyPassword`, `clientSecret`, `refreshToken` or `dbCredentials` are covered too.
 * `detectCookie` deliberately does NOT match: it names a cookie, it does not hold one.
 *
 * @param {string} key
 * @returns {boolean}
 */
export function isSecretKey(key) {
  if (typeof key !== 'string' || key === '') return false;
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (normalized === '') return false;
  if (SECRET_KEYS.has(normalized)) return true;
  return SECRET_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

/**
 * Scrub credentials out of free text: `password=...`, `token: ...`, `Authorization: Bearer ...`,
 * a bare `Bearer <token>`, and every registered secret value.
 *
 * The `(?<!\.)` guard keeps dotted field paths such as `profiles[1].proxy.password: ...` readable
 * instead of swallowing the word that follows them.
 *
 * @param {string} text
 * @param {string[]} [secrets]
 * @returns {string}
 */
export function redactText(text, secrets = []) {
  if (typeof text !== 'string' || text === '') return text;
  let out = text.replace(
    /(?<!\.)((?:password|passwd|pwd|secret|token|api[_-]?key|authorization|cookie|csrf(?:token)?|fb_dtsg|c_user)\s*[=:]\s*)((?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}|"[^"]{1,4096}"|'[^']{1,4096}'|[^\s,;&"'}\]]{1,4096})/gi,
    '$1[REDACTED]',
  );
  out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/g, '$1[REDACTED]');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 6) out = out.split(secret).join('[REDACTED]');
  }
  return out;
}

/**
 * Deep, non-mutating redaction of a value: secret keys become `[REDACTED]`, strings are scrubbed,
 * cycles become `[Circular]`, Errors become plain objects and BigInts become strings.
 *
 * @param {unknown} value
 * @param {string[]} [secrets] extra literal secrets to scrub from every string
 * @returns {unknown}
 */
export function redact(value, secrets = []) {
  const seen = new WeakSet();
  const walk = (item, depth) => {
    if (item === null || item === undefined) return item;
    const type = typeof item;
    if (type === 'string') return redactText(item, secrets);
    if (type === 'number' || type === 'boolean') return item;
    if (type === 'bigint') return item.toString();
    if (type === 'function') return `[Function ${item.name || 'anonymous'}]`;
    if (type === 'symbol') return String(item);
    if (item instanceof Date) return item.toISOString();
    if (item instanceof Error) {
      return {
        name: item.name,
        message: redactText(item.message, secrets),
        stack: redactText(item.stack ?? '', secrets),
      };
    }
    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(item)) return `[Buffer ${item.length} bytes]`;
    if (depth > 8) return '[DepthLimit]';
    if (seen.has(item)) return '[Circular]';
    seen.add(item);
    if (Array.isArray(item)) return item.map((entry) => walk(entry, depth + 1));
    const out = {};
    for (const [key, entry] of Object.entries(item)) {
      out[key] = isSecretKey(key) ? '[REDACTED]' : walk(entry, depth + 1);
    }
    return out;
  };
  return walk(value, 0);
}

/**
 * Collect the literal secret values held in a config so a logger can scrub them out of free text.
 * @param {unknown} value
 * @returns {string[]}
 */
export function collectSecretValues(value) {
  const found = new Set();
  const seen = new WeakSet();
  const walk = (item, secretContext) => {
    if (item === null || item === undefined) return;
    if (typeof item === 'string') {
      if (secretContext && item.length >= 6) found.add(item);
      return;
    }
    if (typeof item !== 'object') return;
    if (seen.has(item)) return;
    seen.add(item);
    if (Array.isArray(item)) {
      for (const entry of item) walk(entry, secretContext);
      return;
    }
    if (item instanceof Date || item instanceof Error) return;
    for (const [key, entry] of Object.entries(item)) {
      walk(entry, secretContext || isSecretKey(key));
    }
  };
  walk(value, false);
  return [...found];
}

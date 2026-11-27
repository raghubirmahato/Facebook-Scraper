/**
 * Structured JSONL logger with redaction, size rotation and a stderr mirror.
 *
 * Design notes
 * ------------
 * - One JSON object per line: `{"time":ISO,"level":"info","logger":"cli","msg":"...",...fields}`.
 * - Files live at `<dir>/<name>-YYYY-MM-DD.log` (local date). Size rotation shifts the current file to
 *   `<name>-YYYY-MM-DD.1.log`, `.1` -> `.2`, ... keeping at most `maxFiles` rotated files.
 * - Writes are synchronous `appendFileSync` calls: a 24/7 daemon writes a handful of lines per second,
 *   and synchronous writes keep ordering exact and lose nothing when the process is killed. Every I/O
 *   path is wrapped, so logging NEVER throws into business logic.
 * - The console mirror goes to **stderr**: stdout stays clean for `--json` command output.
 * - Secret values are redacted twice: by key name (`password`, `token`, `cookie`, ...) and by literal
 *   value (`secrets` option), so a proxy password cannot leak through a message string.
 *
 * The date in the filename is the local day. A process that runs past midnight opens a fresh file and
 * keeps its byte counter consistent per day.
 */
import fs from 'node:fs';
import path from 'node:path';

import { isPlainObject, redact, redactText } from './config.js';
import { ensureDir } from './util/paths.js';

/** Numeric severity of each level. `silent` disables output entirely. */
export const LEVELS = Object.freeze({ debug: 10, info: 20, warn: 30, error: 40, silent: 100 });

const RESERVED_FIELDS = Object.freeze(['time', 'level', 'logger', 'msg']);

function sanitizeName(name) {
  const text = String(name ?? 'app')
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');
  return text === '' ? 'app' : text.slice(0, 64);
}

function dayStamp(date) {
  const y = String(date.getFullYear());
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function clockStamp(date) {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

/** @typedef {{ time: string, level: string, logger: string, msg: string, [key: string]: unknown }} LogEntry */

export class Logger {
  /**
   * Prefer {@link createLogger}.
   * @param {{ name?: string, dir?: string, level?: string, maxBytes?: number, maxFiles?: number,
   *   console?: boolean, json?: boolean, secrets?: string[], bindings?: Record<string, unknown>,
   *   now?: () => Date, onError?: (err: Error) => void }} [options]
   * @param {{ file: string|null, day: string|null, bytes: number }} [shared] internal (child loggers share it)
   */
  constructor(options = {}, shared = undefined) {
    this._options = { ...options };
    this.name = sanitizeName(options.name);
    this.dir = path.resolve(typeof options.dir === 'string' && options.dir !== '' ? options.dir : path.join(process.cwd(), 'logs'));
    this.level = Object.hasOwn(LEVELS, options.level) ? options.level : 'info';
    this.maxBytes = Number.isInteger(options.maxBytes) && options.maxBytes >= 1024 ? options.maxBytes : 5 * 1024 * 1024;
    this.maxFiles = Number.isInteger(options.maxFiles) && options.maxFiles >= 1 ? Math.min(options.maxFiles, 50) : 5;
    /** Mirror to stderr unless explicitly disabled or in JSON mode. */
    this.mirror = options.console !== false && options.json !== true;
    this.secrets = Array.isArray(options.secrets)
      ? [...new Set(options.secrets.filter((secret) => typeof secret === 'string' && secret.length >= 6))]
      : [];
    this.bindings = isPlainObject(options.bindings) ? { ...options.bindings } : {};
    this.now = typeof options.now === 'function' ? options.now : () => new Date();
    this.onError = typeof options.onError === 'function' ? options.onError : null;
    this.closed = false;
    this._ioWarned = false;
    this._shared = shared ?? { file: null, day: null, bytes: 0 };
  }

  /** Absolute path of the active log file (null before the first write). */
  getFile() {
    return this._shared.file;
  }

  /** True when a record at this level would be written. */
  isEnabled(level) {
    const wanted = LEVELS[level];
    if (wanted === undefined) return false;
    return wanted >= (LEVELS[this.level] ?? LEVELS.info);
  }

  debug(message, fields) {
    this._log('debug', message, fields);
  }

  info(message, fields) {
    this._log('info', message, fields);
  }

  warn(message, fields) {
    this._log('warn', message, fields);
  }

  error(message, fields) {
    this._log('error', message, fields);
  }

  /** Log at an explicit level ('debug'|'info'|'warn'|'error'). */
  log(level, message, fields) {
    this._log(level, message, fields);
  }

  /**
   * Derive a logger with extra fixed fields (same file, same level unless overridden).
   * @param {Record<string, unknown>} bindings
   * @returns {Logger}
   */
  child(bindings = {}) {
    const merged = isPlainObject(bindings) ? { ...bindings } : {};
    return new Logger(
      { ...this._options, name: this.name, dir: this.dir, bindings: { ...this.bindings, ...merged } },
      this._shared,
    );
  }

  /** Synchronous writes: nothing is buffered, so this only exists for API symmetry. */
  flush() {
    return true;
  }

  /** Stop writing (idempotent). */
  close() {
    this.closed = true;
  }

  _log(level, message, fields) {
    if (this.closed) return;
    if (!this.isEnabled(level)) return;
    const date = this.now();
    /** @type {LogEntry} */
    const entry = { time: date.toISOString(), level, logger: this.name, msg: '' };
    try {
      entry.msg = redactText(String(message ?? ''), this.secrets);
    } catch {
      entry.msg = '[unserializable message]';
    }

    if (fields !== undefined && fields !== null) {
      const extra = isPlainObject(fields) ? fields : { data: fields };
      const safe = redact({ ...this.bindings, ...extra }, this.secrets);
      for (const [key, value] of Object.entries(isPlainObject(safe) ? safe : {})) {
        if (RESERVED_FIELDS.includes(key)) entry[`field_${key}`] = value;
        else entry[key] = value;
      }
    } else if (Object.keys(this.bindings).length > 0) {
      const safe = redact(this.bindings, this.secrets);
      for (const [key, value] of Object.entries(isPlainObject(safe) ? safe : {})) {
        if (RESERVED_FIELDS.includes(key)) entry[`field_${key}`] = value;
        else entry[key] = value;
      }
    }

    let line;
    try {
      line = `${JSON.stringify(entry)}\n`;
    } catch (err) {
      this._ioFailure(err);
      line = `${JSON.stringify({ time: entry.time, level, logger: this.name, msg: entry.msg, serializationError: String(err?.message ?? err) })}\n`;
    }

    if (this.mirror) this._mirror(date, entry);
    this._append(line, Buffer.byteLength(line, 'utf8'), date);
  }

  _mirror(date, entry) {
    try {
      const extras = Object.entries(entry).filter(([key]) => !RESERVED_FIELDS.includes(key));
      const suffix = extras.length > 0 ? ` ${JSON.stringify(Object.fromEntries(extras))}` : '';
      const level = String(entry.level).toUpperCase().padEnd(5, ' ');
      process.stderr.write(`${clockStamp(date)} ${level} [${entry.logger}] ${entry.msg}${suffix}\n`);
    } catch {
      /* a broken stderr must never break the caller */
    }
  }

  _append(line, size, date) {
    try {
      if (!fs.existsSync(this.dir)) ensureDir(this.dir);
      this._advanceDay(date);
      if (this._shared.bytes > 0 && this._shared.bytes + size > this.maxBytes) this._rotate();
      fs.appendFileSync(this._shared.file, line, 'utf8');
      this._shared.bytes += size;
      this._ioWarned = false;
    } catch (err) {
      this._ioFailure(err);
      // Never advertise a path that could not be written: getFile() stays null so callers and
      // tests can tell "no file" from "file exists and is growing".
      this._shared.bytes = 0;
      this._shared.file = null;
      this._shared.day = null;
    }
  }

  _advanceDay(date) {
    const day = dayStamp(date);
    if (this._shared.file && this._shared.day === day) return;
    this._shared.day = day;
    this._shared.file = path.join(this.dir, `${this.name}-${day}.log`);
    try {
      this._shared.bytes = fs.statSync(this._shared.file).size;
    } catch {
      this._shared.bytes = 0;
    }
  }

  _rotate() {
    const current = this._shared.file;
    if (!current) return;
    const day = this._shared.day;
    const rotated = (n) => path.join(this.dir, `${this.name}-${day}.${n}.log`);
    try {
      fs.rmSync(rotated(this.maxFiles), { force: true });
      for (let n = this.maxFiles - 1; n >= 1; n -= 1) {
        if (fs.existsSync(rotated(n))) fs.renameSync(rotated(n), rotated(n + 1));
      }
      if (fs.existsSync(current)) fs.renameSync(current, rotated(1));
      this._shared.bytes = 0;
    } catch (err) {
      // Rotation is best effort: a file locked by another process or an AV scanner must not
      // stop the run. Re-sync the byte counter so the next write does not retry immediately.
      this._ioFailure(err, true);
      try {
        this._shared.bytes = fs.existsSync(current) ? fs.statSync(current).size : 0;
      } catch {
        this._shared.bytes = 0;
      }
    }
  }

  _ioFailure(err, quiet = false) {
    if (this.onError) {
      try {
        this.onError(err instanceof Error ? err : new Error(String(err)));
      } catch {
        /* an onError hook must not throw back into logging */
      }
    }
    if (quiet || this._ioWarned) return;
    this._ioWarned = true;
    try {
      process.stderr.write(`[logger] cannot write to ${path.join(this.dir, this.name)}-*.log: ${err?.message ?? err}\n`);
    } catch {
      /* ignore */
    }
  }
}

/**
 * Create a logger.
 * @param {ConstructorParameters<typeof Logger>[0]} [options]
 * @returns {Logger}
 */
export function createLogger(options = {}) {
  return new Logger(options);
}

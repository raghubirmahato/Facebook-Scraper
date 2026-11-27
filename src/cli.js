#!/usr/bin/env node
/**
 * CLI dispatcher.
 *
 * Exit codes (stable contract):
 *   0  success (also `--help` / `--version` with no command)
 *   1  runtime failure (command threw, browser crash, failed stealth probe)
 *   2  usage or configuration error (unknown command, bad flag, ConfigError)
 *
 * Command module contract (src/commands/<file>):
 *   export default async function run(ctx) { ... }   // preferred
 *   // or: export async function run(ctx) { ... }
 *   // optional: export const summary = '...'; export const help = '...' | (() => string);
 *   // returning a number sets the process exit code; anything else means 0.
 *
 *   ctx = {
 *     command, argv, rest, config, configPath, profileName, profile, json, logger, root, version
 *   }
 *   `ctx.argv` contains only the flags the dispatcher did not consume, so commands own
 *   their own flag parsing (--target, --seed, ...). Use `parseCommandArgs(ctx.argv)` style parsing.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { ConfigError, collectSecretValues, loadConfig, resolveProfile } from './config.js';
import { createLogger } from './logger.js';
import { pathExists, projectRoot, readJsonFile } from './util/paths.js';

export const EXIT_OK = 0;
export const EXIT_RUNTIME = 1;
export const EXIT_USAGE = 2;

/** Static command registry: name -> module file + documentation. */
export const COMMANDS = Object.freeze({
  login: {
    file: 'login.js',
    summary: 'Sign in once, verify the c_user cookie and export a storageState backup',
    usage: 'login [--profile <name>] [--import-cookies <file>]',
  },
  scrape: {
    file: 'scrape.js',
    summary: 'Scrape the configured targets once (JSONL + CSV + manifest)',
    usage: 'scrape [--profile <name>] [--target <id>] [--force] [--dry-run]',
  },
  daemon: {
    file: 'daemon.js',
    summary: 'Run the 24/7 supervisor: target cycles, checkpoints, watchdog, challenge handling',
    usage: 'daemon [--profile <name>] [--max-cycles <n>]',
  },
  'stealth:check': {
    file: 'stealth-check.js',
    summary: 'Print a JSON fingerprint report from a headless browser; exit non-zero if a probe fails',
    usage: 'stealth:check [--profile <name>]',
  },
  'proxy:check': {
    file: 'proxy-check.js',
    summary: 'Probe configured proxies, score their health and rank the pool',
    usage: 'proxy:check [--profile <name>]',
  },
  status: {
    file: 'status.js',
    summary: 'Show trust, warm-up budget, risk, proxy health and schedule state',
    usage: 'status [--profile <name>]',
  },
});

const COMMAND_ORDER = Object.freeze(['login', 'scrape', 'daemon', 'stealth:check', 'proxy:check', 'status']);

let cachedVersion = null;

/** Version from package.json (cached; never throws). */
export function version() {
  if (cachedVersion !== null) return cachedVersion;
  try {
    const pkg = readJsonFile(path.join(projectRoot(), 'package.json'));
    cachedVersion = typeof pkg?.version === 'string' && pkg.version !== '' ? pkg.version : '0.0.0';
  } catch {
    cachedVersion = '0.0.0';
  }
  return cachedVersion;
}

function writeOut(text) {
  try {
    process.stdout.write(text);
  } catch {
    /* stdout closed (piped into head) - nothing useful to do */
  }
}

function writeErr(text) {
  try {
    process.stderr.write(text);
  } catch {
    /* ignore */
  }
}

/**
 * Split argv into a command, known global flags and the remainder passed through to the command.
 *
 * Global flags are recognised in any position; `--` ends flag parsing; anything starting with `-`
 * that is not a global flag is forwarded so commands can define their own options.
 *
 * @param {string[]} argv
 * @returns {{ command: string|null, flags: {help: boolean, version: boolean, json: boolean, config: string|null, profile: string|null}, rest: string[], error: string|null }}
 */
export function parseArgs(argv = []) {
  const flags = { help: false, version: false, json: false, config: null, profile: null };
  const rest = [];
  let command = null;
  let endOfOptions = false;
  let error = null;

  const readValue = (name, arg, index) => {
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      const value = arg.slice(eq + 1).trim();
      if (value === '') error = `${name} requires a value`;
      return { value: value === '' ? null : value, nextIndex: index };
    }
    const next = argv[index + 1];
    if (next === undefined || String(next).startsWith('-')) {
      error = `${name} requires a value`;
      return { value: null, nextIndex: index };
    }
    return { value: String(next), nextIndex: index + 1 };
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = String(argv[index]);
    if (endOfOptions) {
      rest.push(arg);
      continue;
    }
    if (arg === '--') {
      endOfOptions = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      flags.help = true;
      continue;
    }
    if (arg === '--version' || arg === '-V') {
      flags.version = true;
      continue;
    }
    if (arg === '--json') {
      flags.json = true;
      continue;
    }
    if (arg === '--config' || arg.startsWith('--config=')) {
      const { value, nextIndex } = readValue('--config', arg, index);
      flags.config = value;
      index = nextIndex;
      continue;
    }
    if (arg === '--profile' || arg.startsWith('--profile=')) {
      const { value, nextIndex } = readValue('--profile', arg, index);
      flags.profile = value;
      index = nextIndex;
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') {
      rest.push(arg);
      continue;
    }
    if (command === null) {
      command = arg;
      continue;
    }
    rest.push(arg);
  }

  return { command, flags, rest, error };
}

function commandBlock(name, detail) {
  const spec = COMMANDS[name];
  return `  ${name.padEnd(15)}${spec.summary}${detail ? `\n                 Usage: node src/cli.js ${spec.usage}` : ''}`;
}

/**
 * Help text. With a command name the output focuses on that command.
 * @param {string|null} [command]
 * @param {string|null} [commandHelp] extra help exported by the command module
 */
export function helpText(command = null, commandHelp = null) {
  const lines = [];
  lines.push(`facebook-account-scraper ${version()}`);
  lines.push('Stealth-first Facebook account scraper: anti-detection injection suite + checkpointed harvester.');
  lines.push('');
  if (command && COMMANDS[command]) {
    lines.push(`COMMAND: ${command}`);
    lines.push(`  ${COMMANDS[command].summary}`);
    lines.push(`  Usage: node src/cli.js ${COMMANDS[command].usage}`);
    if (typeof commandHelp === 'string' && commandHelp.trim() !== '') {
      lines.push('');
      lines.push(commandHelp.trimEnd());
    }
    lines.push('');
  }
  lines.push('USAGE');
  lines.push('  node src/cli.js <command> [options]');
  lines.push('  npm run <command> -- [options]        (npm run login, scrape, daemon, stealth:check)');
  lines.push('');
  lines.push('COMMANDS');
  for (const name of COMMAND_ORDER) lines.push(commandBlock(name, command && command === name));
  lines.push('');
  lines.push('GLOBAL OPTIONS');
  lines.push('  --config <path>   Config file (default: $FB_SCRAPER_CONFIG, then config.json, then config.example.json)');
  lines.push('  --profile <name>  Profile to use (default: the command chooses, usually the first enabled profile)');
  lines.push('  --json            Machine-readable output on stdout; suppresses the console log mirror');
  lines.push('  -h, --help        Show this help; add a command name for its usage');
  lines.push('  -V, --version     Print the version');
  lines.push('');
  lines.push('EXIT CODES');
  lines.push('  0  success');
  lines.push('  1  runtime failure (browser crash, unhandled error, failed stealth probe)');
  lines.push('  2  usage or configuration error (unknown command, bad flag, invalid config)');
  lines.push('');
  lines.push('FILES');
  lines.push('  logs/<command>-YYYY-MM-DD.log   JSONL run log (rotated at log.maxBytes, keeping log.maxFiles)');
  lines.push('  out/                            scrape JSONL + CSV + manifest');
  lines.push('  profiles/<profile>/             browser profile and .state/ (sessions, checkpoints, heartbeat)');
  lines.push('  evidence/                       challenge screenshots and HTML snapshots');
  lines.push('');
  lines.push('ENVIRONMENT');
  lines.push('  FB_SCRAPER_CONFIG   Default config path');
  lines.push('  ${ENV:NAME}         Any config string may reference an environment variable');
  lines.push('');
  return `${lines.join('\n')}\n`;
}

async function commandHelpText(name) {
  const spec = COMMANDS[name];
  if (!spec) return null;
  const modulePath = path.join(projectRoot(), 'src', 'commands', spec.file);
  if (!pathExists(modulePath)) return null;
  try {
    const mod = await import(pathToFileURL(modulePath).href);
    const help = mod?.help;
    const value = typeof help === 'function' ? await help() : help;
    return typeof value === 'string' ? value : null;
  } catch {
    // A command module that cannot even be imported must not break `--help`.
    return null;
  }
}

function reportConfigError(err, json) {
  if (err instanceof ConfigError) {
    if (json) {
      writeErr(
        `${JSON.stringify({
          ok: false,
          error: { name: err.name, code: err.code, message: err.message, field: err.field, issues: err.issues },
        })}\n`,
      );
    } else {
      writeErr(`configuration error: ${err.message}\n`);
    }
    return EXIT_USAGE;
  }
  if (json) {
    writeErr(`${JSON.stringify({ ok: false, error: { name: err?.name ?? 'Error', message: err?.message ?? String(err) } })}\n`);
  } else {
    writeErr(`error: ${err?.message ?? String(err)}\n`);
  }
  return EXIT_RUNTIME;
}

/**
 * Run the CLI. Returns the process exit code instead of calling `process.exit`, so tests can drive it.
 * @param {string[]} [argv]
 * @returns {Promise<number>}
 */
export async function main(argv = process.argv.slice(2)) {
  const parsed = parseArgs(argv);

  if (parsed.flags.version) {
    writeOut(`${version()}\n`);
    return EXIT_OK;
  }

  if (parsed.flags.help) {
    const detail = parsed.command && COMMANDS[parsed.command] ? await commandHelpText(parsed.command) : null;
    writeOut(helpText(parsed.command && COMMANDS[parsed.command] ? parsed.command : null, detail));
    return EXIT_OK;
  }

  if (parsed.error) {
    writeErr(`error: ${parsed.error}\n\n${helpText()}`);
    return EXIT_USAGE;
  }

  if (parsed.command === null) {
    writeOut(helpText());
    return EXIT_OK;
  }

  const spec = COMMANDS[parsed.command];
  if (!spec) {
    writeErr(`error: unknown command "${parsed.command}"\n\n${helpText()}`);
    return EXIT_USAGE;
  }

  let config;
  try {
    config = loadConfig(parsed.flags.config ?? undefined);
  } catch (err) {
    return reportConfigError(err, parsed.flags.json);
  }

  if (path.basename(config.meta.source) === 'config.example.json') {
    const note =
      'warning: using config.example.json (no config.json found). Copy it to config.json and set real ' +
      'targets, proxies and fingerprints before a live run.\n';
    if (parsed.flags.json) writeErr(`${JSON.stringify({ warning: note.trim() })}\n`);
    else writeErr(note);
  }

  let profile = null;
  if (parsed.flags.profile) {
    try {
      profile = resolveProfile(config, parsed.flags.profile);
    } catch (err) {
      return reportConfigError(err, parsed.flags.json);
    }
  }

  const logger = createLogger({
    name: parsed.command.replace(/[^A-Za-z0-9._-]+/g, '-'),
    dir: config.log.dir,
    level: config.log.level,
    maxBytes: config.log.maxBytes,
    maxFiles: config.log.maxFiles,
    console: config.log.console,
    json: parsed.flags.json,
    secrets: collectSecretValues(config),
    bindings: { command: parsed.command, pid: process.pid },
  });

  try {
    for (const warning of config.meta.warnings ?? []) logger.warn(warning, { phase: 'config' });

    const modulePath = path.join(projectRoot(), 'src', 'commands', spec.file);
    if (!pathExists(modulePath)) {
      logger.error('command is not implemented yet', { command: parsed.command, expected: modulePath });
      writeErr(`error: command "${parsed.command}" is not available yet (missing ${path.relative(projectRoot(), modulePath)})\n`);
      return EXIT_RUNTIME;
    }

    let mod;
    try {
      mod = await import(pathToFileURL(modulePath).href);
    } catch (err) {
      logger.error('cannot load command module', { command: parsed.command, modulePath, error: err });
      writeErr(`error: cannot load ${path.relative(projectRoot(), modulePath)}: ${err?.message ?? err}\n`);
      return EXIT_RUNTIME;
    }

    const runner =
      typeof mod?.default === 'function' ? mod.default : typeof mod?.run === 'function' ? mod.run : null;
    if (!runner) {
      logger.error('command module does not export a runner', { command: parsed.command, modulePath });
      writeErr(`error: ${path.relative(projectRoot(), modulePath)} must export default async function run(ctx)\n`);
      return EXIT_RUNTIME;
    }

    const ctx = {
      command: parsed.command,
      argv: parsed.rest,
      rest: parsed.rest,
      config,
      configPath: config.meta.source,
      profileName: parsed.flags.profile ?? null,
      profile,
      json: parsed.flags.json,
      logger,
      root: projectRoot(),
      version: version(),
    };

    let result;
    try {
      result = await runner(ctx);
    } catch (err) {
      if (err instanceof ConfigError) return reportConfigError(err, parsed.flags.json);
      const message = err?.message ?? String(err);
      logger.error('command failed', { command: parsed.command, error: err });
      if (parsed.flags.json) {
        writeErr(`${JSON.stringify({ ok: false, error: { name: err?.name ?? 'Error', message } })}\n`);
      } else {
        writeErr(`error: ${message}\n`);
        if (err?.stack && process.env.FB_SCRAPER_DEBUG === '1') writeErr(`${err.stack}\n`);
      }
      return EXIT_RUNTIME;
    }

    if (typeof result === 'number' && Number.isInteger(result) && result >= 0 && result <= 255) return result;
    return EXIT_OK;
  } catch (err) {
    if (err instanceof ConfigError) return reportConfigError(err, parsed.flags.json);
    logger.error('unexpected CLI failure', { error: err });
    writeErr(`error: ${err?.message ?? String(err)}\n`);
    return EXIT_RUNTIME;
  } finally {
    logger.close();
  }
}

const entry = process.argv[1];
const invokedDirectly = (() => {
  if (typeof entry !== 'string' || entry === '') return false;
  try {
    return pathToFileURL(path.resolve(entry)).href === import.meta.url;
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  main()
    .then((code) => {
      process.exitCode = code;
      // Let queued stdout/stderr writes flush (process.exit truncates pipes on Windows), then force
      // the exit so a stray Playwright handle cannot keep the CLI alive.
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        process.exit(code);
      };
      try {
        process.stdout.write('', finish);
      } catch {
        finish();
      }
      const timer = setTimeout(finish, 1500);
      if (typeof timer.unref === 'function') timer.unref();
    })
    .catch((err) => {
      writeErr(`fatal: ${err?.message ?? err}\n`);
      process.exit(EXIT_RUNTIME);
    });
}

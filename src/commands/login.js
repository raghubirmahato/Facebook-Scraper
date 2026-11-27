/**
 * login — sign in once, verify the c_user cookie and export a storageState backup.
 *
 * Usage: login [--profile <name>] [--import-cookies <file>] [--headed] [--no-backup]
 *
 * Flow
 * ----
 * 1. Launch the stealth persistent context for the profile (fingerprint + proxy applied).
 * 2. `--import-cookies <file>`: inject a Playwright storageState/cookies JSON into the context.
 * 3. Open the Facebook home page and look for the configured auth cookie (`c_user` by default).
 * 4. If the cookie is missing and `--headed` was passed, wait for the operator to log in manually.
 * 5. On success, export a storageState backup next to the profile state (unless `--no-backup`).
 *
 * The persistent profile directory keeps cookies across runs, so after one successful login the
 * scraper/daemon commands start authenticated without touching this command again.
 */
import fs from 'node:fs';

import {
  ensureDir,
  pathExists,
  readJsonFile,
  writeJsonFile,
} from '../util/paths.js';
import {
  launchStealthContext,
  resolveSession,
} from '../stealth/launch.js';
import { ConfigError } from '../config.js';

/** Normalise an imported JSON file into cookies Playwright accepts. */
function cookiesFromImport(data) {
  const raw = Array.isArray(data) ? data : Array.isArray(data?.cookies) ? data.cookies : [];
  const cookies = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.name !== 'string' || entry.name === '') continue;
    if (typeof entry.value !== 'string') continue;
    const cookie = {
      name: entry.name,
      value: entry.value,
      domain: typeof entry.domain === 'string' && entry.domain !== '' ? entry.domain : '.facebook.com',
      path: typeof entry.path === 'string' && entry.path !== '' ? entry.path : '/',
    };
    if (entry.expires !== undefined && entry.expires !== null) {
      const expires = Number(entry.expires);
      if (Number.isFinite(expires) && expires > 0) cookie.expires = expires;
    }
    if (entry.httpOnly === true) cookie.httpOnly = true;
    if (entry.secure === true) cookie.secure = true;
    if (entry.sameSite === 'Lax' || entry.sameSite === 'Strict' || entry.sameSite === 'None') {
      cookie.sameSite = entry.sameSite;
    }
    cookies.push(cookie);
  }
  return cookies;
}

/** Read the auth cookie name from config without letting `??` leak into the comparison. */
function detectCookieName(config) {
  const configured = config?.auth?.detectCookie;
  return typeof configured === 'string' && configured.trim() !== '' ? configured.trim() : 'c_user';
}

/**
 * @param {object} ctx CLI context
 * @returns {Promise<number>} process exit code
 */
export async function run(ctx) {
  const { config, logger, json, profile, argv } = ctx;

  const importIndex = argv.indexOf('--import-cookies');
  const importCookies = importIndex >= 0 ? argv[importIndex + 1] : null;
  const headed = argv.includes('--headed');
  const noBackup = argv.includes('--no-backup');

  if (importIndex >= 0 && (importCookies === undefined || importCookies === null || importCookies === '')) {
    throw new ConfigError('--import-cookies needs a file path', { field: 'importCookies' });
  }

  const session = await resolveSession(profile, {});
  const launchTarget = { ...profile, ...session };

  const { context, close } = await launchStealthContext(launchTarget, {
    headless: !headed,
    stealth: true,
    profileUserDataDir: profile.userDataDir,
  });

  let success = false;
  const cookieName = detectCookieName(config);

  try {
    if (importCookies) {
      const file = importCookies;
      if (!(await pathExists(file))) {
        throw new ConfigError(`import-cookies file not found: ${file}`, { field: 'importCookies' });
      }
      const state = readJsonFile(file);
      const cookies = cookiesFromImport(state);
      if (cookies.length === 0) {
        throw new ConfigError(`import-cookies file has no usable cookies: ${file}`, { field: 'importCookies' });
      }
      await context.addCookies(cookies);
      logger.info('imported cookies', { file, cookies: cookies.length });
    }

    const page = await context.newPage();
    try {
      const loginUrl = config.baseUrl || 'https://www.facebook.com';
      await page.goto(loginUrl, {
        waitUntil: 'domcontentloaded',
        timeout: config.auth?.loginTimeoutMs ?? 300000,
      });

      const hasAuthCookie = async () => {
        const cookies = await context.cookies();
        return cookies.some((cookie) => cookie.name === cookieName && cookie.value !== '');
      };

      if (await hasAuthCookie()) {
        success = true;
      } else if (headed) {
        logger.info(`no ${cookieName} cookie; log in in the opened browser window, then press Enter here`);
        await new Promise((resolve) => {
          const onData = () => {
            process.stdin.off('data', onData);
            resolve();
          };
          process.stdin.on('data', onData);
          process.stdin.resume();
        });
        success = await hasAuthCookie();
      } else {
        logger.error(`login failed: no ${cookieName} cookie (re-run with --headed to log in manually)`);
      }

      if (success) {
        logger.info('login verified', { cookie: cookieName });
      }

      // Export a storageState backup next to the profile state.
      if (success && config.auth?.exportStorageState !== false && !noBackup) {
        const statePath = profile.auth?.storageStatePath ?? `${profile.stateDir}/storage-state.json`;
        await ensureDir(profile.stateDir ?? profile.userDataDir);
        writeJsonFile(statePath, JSON.stringify(await context.storageState(), null, 2));
        logger.info('storageState exported', { path: statePath });
      }
    } finally {
      await page.close().catch(() => {});
    }
  } finally {
    await close();
  }

  const report = { ok: success, profile: profile.name, timestamp: new Date().toISOString() };
  if (json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  return success ? 0 : 1;
}

export const summary = 'Sign in once, verify the c_user cookie and export a storageState backup';

export async function help() {
  return `
login [--profile <name>] [--import-cookies <file>] [--headed] [--no-backup]

Launches a stealth-hardened persistent browser context with the profile's fingerprint and proxy.
- If the profile already has a session, the c_user cookie is verified and the command succeeds.
- --import-cookies <file> injects a Playwright storageState (or a bare cookies array) JSON file.
- --headed shows the browser so you can log in manually (waits for Enter before verifying).
- --no-backup skips the storageState export (written to the profile state directory by default).
  `.trim();
}
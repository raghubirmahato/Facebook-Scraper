/**
 * login — sign in once, verify the c_user cookie and export a storageState backup.
 *
 * Usage: login [--profile <name>] [--import-cookies <file>] [--headed] [--no-backup]
 */
import { chromium } from 'playwright';
import { pathExists, projectRoot, readJsonFile, writeJsonFile, ensureDir } from '../util/paths.js';
import { launchStealthContext, resolveSession } from '../stealth/launch.js';
import { ConfigError } from '../config.js';

/**
 * @param {object} ctx CLI context
 * @returns {Promise<number>} process exit code
 */
export async function run(ctx) {
  const { config, logger, json, profile, argv } = ctx;

  const importCookies = argv.findIndex((a) => a === '--import-cookies') >= 0 ? argv[argv.indexOf('--import-cookies') + 1] : null;
  const headed = argv.includes('--headed');
  const noBackup = argv.includes('--no-backup');

  if (importCookies) {
    if (!await pathExists(importCookies)) {
      throw new ConfigError(`import-cookies file not found: ${importCookies}`, { field: 'importCookies' });
    }
    const state = readJsonFile(importCookies);
    logger.info('imported cookies', { file: importCookies, cookies: state?.cookies?.length ?? 0 });
  }

  const session = await resolveSession(profile, config, { importState: importCookies });

  const { browser, context, close } = await launchStealthContext(session, {
    headless: !headed,
    stealth: true,
    profileUserDataDir: profile.userDataDir,
  });

  const page = await context.newPage();
  let success = false;

  try {
    // Go to Facebook home — if we have cookies it will log us in, otherwise we wait for manual login
    await page.goto(config.baseUrl || 'https://www.facebook.com', { waitUntil: 'domcontentloaded', timeout: config.auth?.loginTimeoutMs ?? 300000 });

    // Detect login via c_user cookie
    const cookies = await context.cookies();
    const cUser = cookies.find((c) => c.name === config.auth?.detectCookie ?? 'c_user');

    if (!cUser) {
      if (headed) {
        logger.info('no c_user cookie; waiting for manual login... press Enter in this terminal when done');
        await new Promise((resolve) => process.stdin.once('data', resolve));
        const cookies2 = await context.cookies();
        const cUser2 = cookies2.find((c) => c.name === config.auth?.detectCookie ?? 'c_user');
        success = !!cUser2;
      } else {
        logger.error('login failed: no c_user cookie (run with --headed to log in manually)');
        success = false;
      }
    } else {
      logger.info('login verified via cookie', { cookie: config.auth?.detectCookie ?? 'c_user', value: cUser.value.slice(0, 8) + '...' });
      success = true;
    }

    // Export storageState backup
    if (success && config.auth?.exportStorageState !== false && !noBackup) {
      const outDir = path.join(projectRoot(), 'profiles', profile.name);
      await ensureDir(outDir);
      const statePath = path.join(outDir, 'storageState.json');
      await context.storageState({ path: statePath });
      logger.info('storageState exported', { path: statePath });
    }
  } finally {
    await page.close().catch(() => {});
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

Launches a stealth-hardened browser context with the profile's fingerprint and proxy.
- If the profile already has a storageState, it is loaded and the session resumes.
- Otherwise (or with --import-cookies) the browser opens facebook.com and waits for you to log in.
- On success the c_user cookie is verified and a storageState backup is written to profiles/<name>/storageState.json.
- Use --headed to see the browser and log in manually; without it the command expects an existing session.
- --no-backup skips the storageState export.
  `.trim();
}
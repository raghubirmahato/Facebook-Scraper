# Facebook Account Scraper — Stealth-First Anti-Detection Suite

> **Target:** Facebook-hosted content, scraped through a logged-in account.
> **Platform:** Node.js v24 (ESM) + Playwright Chromium (headless).
> **Status:** Ready for live use. 390 automated tests pass (unit, real-browser and command-level integration); `stealth:check` verified in real Chromium.

## What this delivers

A complete, runnable CLI for harvesting Facebook account data (profiles, friends, timeline posts,
groups, pages) behind an anti-detection injection suite that defeats client-side bot fingerprinting.

| Component | File | What it does |
|---|---|---|
| **Base hardening** | `src/stealth/base.js` | `navigator.webdriver=false`, UA/platform/UA-CH coherence, Chrome plugins/mimeTypes table, permissions/Notification consistency, display surface (screen metrics, `devicePixelRatio`, `maxTouchPoints`, `cookieEnabled`), automation-global scrubbing |
| **Canvas** | `src/stealth/canvas.js` | Cryptographic dynamic noise injection: SHA-256-keyed +/-2 RGB perturbation on `toDataURL`/`toBlob`/`getImageData` (+OffscreenCanvas), stable per session per content |
| **WebGL** | `src/stealth/webgl.js` | Vendor/renderer masking per GPU profile (NVIDIA / Intel / Apple), `WEBGL_debug_renderer_info` coherence, no Google/SwiftShader/ANGLE strings |
| **Audio** | `src/stealth/audio.js` | Dynamic frequency dispersion randomization on `AnalyserNode` fft/time-domain + `AudioBuffer.getChannelData`, micro-noise below perceptual threshold, byte-stable per session |
| **WebRTC** | `src/stealth/webrtc.js` | Strict public-IP shield: ICE candidate filtering, SDP scrubbing (candidate/c/origin lines), `.local`/RFC1918/link-local/multicast/mDNS rejected, allowedPublicIps allow-list |
| **Human behavior** | `src/human/` | Bezier mouse paths, variable typing, scroll inertia, reading pauses, per-action jitter |
| **Session store** | `src/session/store.js` | Per-session deterministic fingerprint persisted across runs, profile↔fingerprint↔proxy binding |
| **Scrape engine** | `src/scraper/` | DOM extraction + `/api/graphql/*` interception, generic entity tree-walker, normalize/dedupe by `type:id`, JSONL/CSV export, incremental checkpoint/resume (`src/scraper/checkpoint.js`), retry with jittered backoff (`src/util/retry.js`) |
| **Daemon** | `src/daemon/` | 24/7 supervisor loop, token-bucket rate limiting, quiet hours, challenge detection + exponential backoff, profile/proxy rotation, watchdog heartbeat, per-cycle crash recovery and browser relaunch |

## Quick start

```powershell
# 1. Install dependencies
npm install

# 2. Install Playwright Chromium (cached on this host already)
npx playwright install chromium

# 3. Copy config template and fill in real values
Copy-Item config.example.json config.json
# Edit config.json: set real proxies, allowedPublicIps, targets, and export FB_PROXY_PASSWORD

# 4. Run the stealth fingerprint probe (verify anti-detection before any live run)
npm run stealth:check -- --profile primary --json

# 5. Sign in once (headed so you can complete the login form)
npm run login -- --profile primary --headed

# 6. Scrape once
npm run scrape -- --profile primary

# 7. Run the 24/7 daemon (Ctrl+C to stop gracefully)
npm run daemon -- --profile primary --max-cycles 0
```

Exit codes: `0` success, `1` runtime failure, `2` usage/config error.

## How the injection suite works

### Canvas — cryptographic dynamic noise injection
Every canvas read is perturbed per-pixel per-channel by `(k mod 5) - 2` where `k` is derived from

```
SHA-256(sessionSeed || contentHash || pixelIndex || channel)
```

implemented as a keyed xorshift128 block stream (one SHA-256 per block), so:

- **Stable within a session**: the same canvas content always produces the same noisy output — exactly like a real GPU.
- **Different across sessions/seeds**: two sessions with different seeds report different fingerprints.
- **Non-blank**: noise is bounded `+/-2` per channel, never zero-alpha, never destroys the image.
- **Never double-patched**: idempotency guard per module per page.

Patches `HTMLCanvasElement.prototype.toDataURL`, `toBlob`, `CanvasRenderingContext2D.getImageData` and the `OffscreenCanvas` pair. Tainted (cross-origin) canvases keep native `SecurityError` semantics.

### WebGL — vendor/renderer spoofing
Replaces the headless Chromium SwiftShader fingerprint with a hardware profile:

| Profile | Vendor | Renderer examples |
|---|---|---|
| `nvidia` | NVIDIA Corporation | NVIDIA GeForce RTX 4060 / RTX 3060 |
| `intel` | Intel Inc. | Intel(R) Iris(R) Xe Graphics / UHD Graphics 630 |
| `apple` | Apple Inc. | Apple M2 / Apple M3 GPU |

The renderer variant is chosen deterministically from the session seed and stable for the whole session. `getExtension('WEBGL_debug_renderer_info')` returns coherent values, `VERSION`/`SHADING_LANGUAGE_VERSION` stay coherent, and no `Google`, `SwiftShader`, `ANGLE (Google`, or `llvmpipe` string can appear.

### Audio — dynamic frequency dispersion randomization
Patches `AnalyserNode.getFloatFrequencyData`/`getByteFrequencyData`/`getFloatTimeDomainData`/`getByteTimeDomainData` and `AudioBuffer.getChannelData`:

- Float surfaces: per-sample micro-noise `steps * ulp32(v)`, relative term `|v| * 1e-7`, cap `1e-5` (spectral) / `1e-6` (time-domain), below perceptual threshold (~−140 dBFS).
- Byte surfaces: deterministic `-2..+2` integer jitter clamped to `0..255`.
- Silence (`0`), `-Infinity` and `NaN` untouched so a page's "is this band silent" logic keeps working.
- Plan cached per `(method, length)`: repeated reads are a memcpy, byte-stable within a session, seed-different across sessions.

### WebRTC — strict public IP shield & local candidate filtering
Wraps `window.RTCPeerConnection` / `webkitRTCPeerConnection`:

- ICE `icecandidate` events whose candidate is private (RFC1918, link-local, loopback, CGNAT, multicast, ULA, mDNS `.local`, any hostname) are dropped.
- SDP `a=candidate:`/`c=`/`o=` lines rewritten through `filterSdp`; `0.0.0.0`/`::` placeholder preserved.
- `createOffer`/`createAnswer`/`setLocalDescription` rewritten; rejection and argument-count semantics untouched.
- `allowedPublicIps` allow-list: when non-empty, any public IP not on the list is blocked too (declared egress only).
- `onicecandidate` handler slot wrapped behind a filtered listener so a page assigning `pc.onicecandidate = fn` cannot bypass the shield.
- Fail closed: blocked candidate events are not delivered; legitimate connections still complete.

### Base hardening
- `navigator.webdriver` → `false`; any own `webdriver` on navigator deleted.
- `--enable-automation` removed at launch; `--disable-blink-features=AutomationControlled` added.
- `window.chrome` object with `loadTimes()`, `csi()`, `app`, and a hidden `runtime` with `connect`/`sendMessage`/`getManifest`.
- Plugins/mimeTypes matching the five desktop Chrome PDF plugins (index vs named property enumerability, prototypes).
- `languages`/`language`/`platform`/`hardwareConcurrency`/`deviceMemory` from the configured fingerprint.
- `navigator.userAgentData` brands/UA-CH coherent with `navigator.userAgent`.
- `permissions.query` states stable and coherent with `Notification.permission`.
- **Display surface**: `screen.width/height/availWidth/availHeight/colorDepth/pixelDepth`, `window.devicePixelRatio`, `navigator.maxTouchPoints` (0 on desktop) and `navigator.cookieEnabled` match the configured fingerprint, so a device-story mismatch cannot expose the emulation.
- Automation globals (`__playwright*`, `__pw_*`, `cdc_*`, `__nightmare`, `callPhantom`, `_selenium*`, `__driver_*`, `domAutomation*`, `$wdc_*`, `__lastWatir*`, `<html webdriver>` attribute) deleted from `window`, `document`, `navigator`.

### Incremental scraping & resume

Each target has a checkpoint at `<stateDir>/checkpoints/target-<id>.json` containing the record keys
(`type:id`) already exported plus the last cursor. A normal `scrape` (and every daemon cycle) exports
only records not yet seen; `--force` ignores the checkpoint. The manifest reports `recordCount`
(fresh), `skipped` and per-target counts, and is written even when a run finds nothing new — so
monitoring can distinguish "no run" from "no new data". A corrupted checkpoint is moved aside and
treated as missing instead of stopping the harvest, and the key set is bounded so the file cannot
grow without limit.

Transient navigation failures (timeouts, connection resets, mid-flight closes) are retried with
jittered exponential backoff (`src/util/retry.js`); fatal errors (bad URL, config/stealth error) are
not retried, because retrying those only burns the account's action budget.

## Human behavior

Located in `src/human/`:

- **Bezier mouse** — cubic bezier paths with control-point jitter, variable speed, micro-pauses.
- **Variable typing** — per-keystroke delays drawn from a lognormal-ish distribution, occasional correction pauses.
- **Scroll inertia** — exponential-decay scroll bursts, pause-and-read behavior.
- **Reading pauses** — time-on-page proportional to visible content length, plus jitter.

The human module is applied per action inside the scrape engine (wrap clicks/types/scrolls as needed).

## Session & fingerprint consistency

A session = `{profile, proxy, fingerprint}`. The fingerprint is derived deterministically from
`profile.fingerprint.seed` and persisted once per session; it is never re-rolled mid-session
(rotating a fingerprint mid-session is itself a bot signal). The store binds each profile to its
userDataDir, cookies/storageState, proxy, and health score.

## CLI commands

| Command | Purpose | Key flags |
|---|---|---|
| `login` | Sign in once, verify `c_user`, export `storageState` backup | `--profile`, `--import-cookies`, `--headed`, `--no-backup` |
| `scrape` | Harvest configured targets once (JSONL + CSV + manifest) | `--profile`, `--target <id>`, `--force`, `--dry-run`, `--json` |
| `daemon` | 24/7 supervisor: cycles, checkpoints, watchdog, challenge handling | `--profile`, `--max-cycles <n>`, `--target <id>`, `--json` |
| `stealth:check` | Print JSON fingerprint probe report; exit non-zero on any failure | `--profile`, `--json` |

### `stealth:check` report fields

- `base`: webdriver, UA, platform, languages, cores, memory, screen, plugins, mimeTypes, chrome object, UA-CH, kernel errors
- `canvas`: dataUrl, scene, dimensions, moduleApplied
- `webgl`: webgl1/webgl2 `getParameter` map, debugRenderer vendor/renderer, forbidden-pattern scan
- `audio`: frequency/time-domain checksums, stability map, moduleApplied
- `webrtc`: available, gathered ICE candidates, leak scan, moduleApplied

All modules must report `moduleApplied: true`, `failures` must be empty, and exit code must be `0`.

## Configuration

Copy `config.example.json` to `config.json` (gitignored). Sections:

| Section | Key fields |
|---|---|
| `baseUrl` | Facebook base URL |
| `graphqlPathPrefix` | `/api/graphql` interception prefix |
| `log` | dir, level, rotation |
| `output` | dir, formats (`jsonl`, `csv`), manifest |
| `evidence` | dir, screenshots/html capture, retainDays |
| `browser` | headless, slowMo, timeoutMs, viewport |
| `auth` | detectCookie (`c_user`), loginTimeoutMs, exportStorageState |
| `daemon` | cycleDelayMs, heartbeatIntervalMs, watchdogStaleMs, cooldownMs, rotateOnUnhealthy, crashBackoff, challengeBackoff |
| `allowedPublicIps` | public IPs the proxy may legitimately present |
| `proxyPool` | proxy definitions with `${ENV:VAR}` password substitution |
| `rateLimit` | tokensPerHour, burst, min/maxActionDelayMs, perRunBudget, per-hour/day caps |
| `quietHours` | start/end/timezone |
| `profiles` | name, userDataDir, proxy, fingerprint {gpuProfile, seed, canvasNoise, audioNoise, webglMask, webrtcShield, baseHardening, userAgent, platform, languages, locale, timezone, hardwareConcurrency, deviceMemory, screen} |
| `targets` | id, kind (page/profile/group), url, enabled, incremental, maxItems, maxScrolls, includeMedia, profiles |

Secrets are resolved from `${ENV:VAR}` at load time and never committed. `envDefaults` in the example template exists only so `config.example.json` loads without real secrets.

## Verification harness

### `npm run stealth:check`

Launches headless Chromium with the full injection suite and prints a JSON fingerprint report. Exit non-zero if any probe fails. Verified probes:

1. **navigator.webdriver === false**, no Playwright/Puppeteer/CDP globals detectable
2. **Chrome UA / plugins / UA-CH coherent**, no `Headless` string
3. **Canvas**: dataUrl non-blank, stable across repeated reads, differs across seeds
4. **WebGL**: `UNMASKED_VENDOR/RENDERER` = configured profile, zero forbidden strings (`Google`, `SwiftShader`, `ANGLE (Google`, `llvmpipe`, `Mesa`)
5. **Audio**: reads changed vs vanilla, byte-stable across repeated reads, all five surfaces patched
6. **WebRTC**: no private/link-local/mDNS candidates in gathered ICE, allowedPublicIps enforced

### `npm test`

390 tests via `node --test`, all running in real headless Chromium or against loopback fixtures (never `facebook.com`):

| Suite | Coverage |
|---|---|
| `tests/unit/` | noise rules (canvas/audio/seed), rate limiter, quiet hours, backoff, challenge classifier, GraphQL walker/normalize, proxy rotation, config validation, logger, human PRNG, checkpoint store, retry/backoff |
| `tests/browser/` | all 4 stealth injections in real page, base hardening (incl. display surface), launch hardening, extractors (DOM fixtures), GraphQL interception, session store, health scoring |
| `tests/integration/` | `scrape` end to end over loopback (JSONL + CSV + manifest), incremental rerun skips everything, `--force` re-exports, `daemon --max-cycles 1` writes heartbeat + checkpoint, and a hard assertion that no facebook.com request was made |

## Daemon operation (24/7)

```
npm run daemon -- --profile primary
```

Behavior per cycle:

1. External watchdog heartbeat written first (`.hackdev/daemon-heartbeat`), then a browser health check: a closed page (crashed renderer) is relaunched before any navigation.
2. Respect quiet hours (if configured).
3. Acquire token-bucket rate-limit budget; skip cycle on timeout.
4. For each enabled target: navigate (with retry) → challenge detection → extract (DOM + GraphQL) → merge/dedupe → incremental filter → checkpoint → polite delay.
5. On challenge (checkpoint/captcha/unusual activity/temporarily blocked): capture evidence (screenshot + HTML), exponential backoff, mark session unhealthy, rotate profile/proxy, cooldown.
6. On success: record health success, write checkpoint, continue.
7. A failed cycle (crash, navigation exhaustion, unexpected error) is caught, evidence is captured, `crashBackoff` is applied and the browser is relaunched — the daemon never exits because one cycle failed.
8. Graceful SIGINT/SIGTERM shutdown.

The heartbeat makes an external supervisor able to detect a wedged process (a heartbeat older than
`daemon.watchdogStaleMs`), and evidence is pruned after `evidence.retainDays`.

## Windows 24/7 supervision

For unattended operation on Windows, run the daemon under a supervisor:

```powershell
# Simple loop wrapper (restart on crash)
while ($true) {
  npm run daemon -- --profile primary --max-cycles 0
  Write-Warning "daemon exited, restarting in 30s..."
  Start-Sleep -Seconds 30
}
```

Or register as a Windows Service via `nssm`/`winsw` with `node src/cli.js daemon --profile primary`. Point the service working directory at `E:\Facebook Account Scraper` and set `FB_PROXY_PASSWORD` in the service environment.

## Limitations & residual risk

Be honest about what this can and cannot guarantee:

1. **IP reputation** matters more than any client-side injection. A datacenter/residential IP with a bad reputation will trigger challenges regardless of fingerprint quality. Use quality proxies and rotate.
2. **Account age & history** — new or low-trust accounts are challenged more aggressively. Warm accounts survive longer.
3. **Server-side behavioral ML** — Facebook analyzes interaction timing, click patterns, navigation depth, and session duration server-side. Human behavior emulation reduces but does not eliminate this signal.
4. **Fingerprint consistency** — UA/UA-CH/WebGL/Canvas/Audio/WebRTC must all agree with one coherent device story. Mixing profiles (e.g., Apple UA with NVIDIA WebGL) is an instant mismatch.
5. **No absolute guarantee** — Facebook's bot detection is proprietary and constantly evolving. This suite raises the cost of detection significantly; it does not make blacklisting impossible.
6. **Legal/ToS** — scraping Facebook may violate its Terms of Service. Use only on accounts and data you are authorized to access, at your own risk.

## What stays out of version control

```
config.json        # real secrets, proxies, targets
profiles/*         # live session cookies, storageState
logs/*             # structured run logs
evidence/*         # challenge screenshots + HTML snapshots
out/*              # JSONL/CSV/manifest harvest output
node_modules/      # dependencies
.env               # environment overrides
```

`config.example.json` is the committed template; copy it and fill in real values before a live run.

## Project structure

```
E:\Facebook Account Scraper\
├── README.md                      # this file
├── config.example.json            # committed config template
├── package.json                   # scripts + playwright dependency
├── .gitignore
├── src/
│   ├── cli.js                     # CLI dispatcher (login/scrape/daemon/stealth:check)
│   ├── commands/
│   │   ├── login.js
│   │   ├── scrape.js
│   │   ├── daemon.js
│   │   └── stealth-check.js
│   ├── config.js                  # config load/validation + ENV substitution
│   ├── logger.js                  # structured rotating logger
│   ├── util/paths.js              # filesystem helpers
│   ├── stealth/
│   │   ├── manager.js             # module registry, composition, application
│   │   ├── native.js              # in-page __fbStealth kernel (SHA-256, keyed hash, native preservation)
│   │   ├── base.js                # base navigator hardening
│   │   ├── canvas.js              # canvas cryptographic noise
│   │   ├── webgl.js               # WebGL vendor/renderer masking
│   │   ├── audio.js               # AudioContext dispersion noise
│   │   ├── webrtc.js              # WebRTC public-IP shield
│   │   ├── launch.js              # launch hardening + proxy normalization
│   │   └── seed.js                # deterministic fingerprint seed handling
│   ├── human/
│   │   ├── index.js               # behavior orchestration
│   │   ├── bezier.js              # bezier mouse paths
│   │   └── prng.js                # seeded PRNG
│   ├── scraper/
│   │   ├── extractors/            # DOM extractors (profile, friends, timeline, group-page) + merger
│   │   ├── graphql/               # interceptor, entity walker, normalizer
│   │   └── ...
│   ├── session/
│   │   └── store.js               # per-session fingerprint persistence + health scoring
│   ├── daemon/
│   │   ├── backoff.js, challenge.js, evidence.js, health.js, proxy-rotation.js
│   └── rate/
│       ├── index.js, window.js, quiet-hours.js
├── tests/
│   ├── unit/                      # pure-logic tests (node --test)
│   ├── browser/                   # real-browser stealth + extractor tests
│   ├── integration/               # command-level loopback tests (scrape + daemon)
│   └── helpers/stealth-browser.js
├── fixtures/
│   └── dom/                       # profile/timeline/friends/group HTML fixtures (offline only)
├── profiles/                      # gitignored: live browser profiles
├── logs/                          # gitignored: structured logs
├── evidence/                      # gitignored: challenge screenshots/HTML
└── out/                           # gitignored: JSONL/CSV/manifest output
```

---

**HackDev — anti-detection suite ready for deployment.** All four injection modules verified in real Chromium, all 390 tests green (unit + real browser + command-level integration), zero facebook.com network contact during automated verification.
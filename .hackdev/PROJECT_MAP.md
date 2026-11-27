# PROJECT MAP — "Facebook Account Scraper + Anti-Detection Suite"

Scout report for the planning council. Written 2026-11-27 (Asia/Katmandu). Read-only reconnaissance:
**no project file was created or modified**; this note under `.hackdev/` is the only artifact.

---

## 0. Status: GREENFIELD — the workspace is completely empty

Evidence:

```
PS> cmd /c "dir /a \"E:\Facebook Account Scraper\""
 Directory of E:\Facebook Account Scraper
11/27/2026  01:15 AM    <DIR>          .
11/27/2026  01:15 AM    <DIR>          ..
               0 File(s)              0 bytes
               2 Dir(s)  24,752,148,480 bytes free

PS> (Get-ChildItem -Force -Recurse -LiteralPath "E:\Facebook Account Scraper").Count
0
```

Probes for `.hackdev`, `.hackdev/MEMORY.md`, `.hackdev/PROGRESS.md`, `.git`, `package.json`, `src`,
`tests`, `fixtures`, `node_modules`, `README.md`, `config.example.json`, `.gitignore` → **all `False`**.
`git -C "E:\Facebook Account Scraper" status` → `fatal: not a git repository`.

Consequence for planners: **nothing to integrate with, nothing to resume.** There is no existing code,
no package manager lockfile, no git history, no long-term memory (`MEMORY.md`) and no run ledger
(`PROGRESS.md`). Every path listed as a "key file" below is **to be created by the builders** — none
exists yet. "Resume" is not an option; this is a from-scratch build.

---

## 1. What the project is

Two halves in one Node.js CLI/deliverable:

- **(A) Stealth injection suite** — composable Playwright `addInitScript` modules that defeat
  client-side fingerprinting: base hardening, canvas "noise" (HMAC/SHA-256 keyed, stable per session),
  WebGL vendor/renderer masking by GPU profile, audio micro-noise, WebRTC public-IP shield; plus human
  behaviour emulation and session/fingerprint consistency.
- **(B) Scraping engine** — logged-in persistent-context harvest of profiles, friends, timeline posts
  (DOM + `/api/graphql/*` response interception with a generic entity tree-walker), JSONL/CSV output,
  checkpoints, token-bucket rate limiting, challenge detection, proxy/profile rotation, 24/7 daemon.

Reported target directory: `E:\Facebook Account Scraper` (note the **space** in the path).

No UI. The surface is the CLI (`login`, `scrape`, `daemon`, `stealth:check`) plus log files.

---

## 2. Stack and versions — what is actually installed on this host

| Component | Verified value | How verified |
|---|---|---|
| OS | Windows 11 Pro, build 10.0.26300, x64, 16 CPUs, 15.2 GiB RAM | host facts |
| Node.js | **v24.18.0** | `node --version` |
| npm | **11.16.0** | `npm --version`; `npx --version` = 11.16.0 |
| Shell | Windows PowerShell **5.1** (Windows PowerShell, not pwsh 7) | error-record format of native cmds |
| Target drive | `E:` **NTFS**, 99.8 GB total, **23.1 GB free** | `Get-Volume -DriveLetter E` |
| npm registry | **reachable** — `npm ping` → `PONG 307ms` | `npm ping` |
| `playwright` latest on registry | **1.65.1** | `npm view playwright version` |
| `playwright` CLI | bin entry **`{ playwright: 'cli.js' }`** | `npm view playwright@1.65.1 bin` |
| `playwright` installed globally | **NO** — global npm tree is only `bun@1.4.4`, `pnpm@11.28.9` | `npm ls -g --depth=0` |
| `playwright@1.65.1` install cost | **2.3 s, 2 packages** (temp dir, isolated) | `npm install playwright@1.65.1` → `added 2 packages in 2s`, exit 0 |
| Chromium browser for 1.65.1 | **already cached**: `%LOCALAPPDATA%\ms-playwright\chromium-1255` | `browsers.json` of 1.65.1 pins chromium **revision 1255**, `browserVersion 159.0.8154.6` |
| Cached browser layout | `chromium-1255\chrome-win64\chrome.exe` (NOT `chrome-win`), 307 files, **473,873,781 bytes**, `INSTALLATION_COMPLETE` present | directory listing + `--version` |
| Headless shell | `chromium_headless_shell-1255\chrome-headless-shell-win64\chrome-headless-shell.exe`, 290 files, 300,652,590 bytes | directory listing + `--version` |
| Browser version | `Google Chrome for Testing 159.0.8154.6` | `chrome.exe --version` |
| Stale extra cache | `chromium-1234`, `chromium_headless_shell-1234`, `firefox-1538` (not used by 1.65.1; 1.65.1 wants firefox **1572**) | dir listing vs `browsers.json` |
| Fallback system browsers | Chrome **158.0.8127.37** (`C:\Program Files\Google\Chrome\Application\chrome.exe`), Edge **158.0.4370.33** (`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`) | version-info probe |
| Test runner | **`node --test` works with ESM** — 1 pass, 0 fail, exit 0 | temp probe `npm run test` |

**Key build-cost finding:** because Playwright **1.65.1** is current and its chromium revision **1255** is
already fully installed with a valid `INSTALLATION_COMPLETE` marker, `npx playwright install chromium`
should be a no-op on this host. **Pin `playwright@1.65.1` (or `^1.65.1` staying on 1.65.x)** — moving to
a future major whose chromium revision differs would trigger a ~450 MB download. `firefox-1538` in the
cache does **not** match 1.65.1's firefox 1572; irrelevant here (chromium-only mission) but don't assume a
firefox install is usable.

---

## 3. Entry points

**Planned CLI entry points** (from the mission spec; **none exist yet**):

- `src/cli.js` (or equivalent dispatcher) → subcommands `login`, `scrape`, `daemon`, `stealth:check`
- npm scripts that must exist: `login`, `scrape`, `daemon`, `stealth:check`, `test`
- `stealth:check` must print a JSON fingerprint report and **exit non-zero** if any probe fails.

**Planned library entry points** (to be created): stealth manager/composer, extractors (profile, friends,
timeline), GraphQL interceptor + entity walker, rate limiter, checkpoint store, daemon supervisor, logger.

There is no server, no HTTP surface, and no GUI. Nothing to attach a browser UI to.

---

## 4. Commands

### Verified to exist and work on this host

```powershell
node --version                       # v24.18.0
npm --version                        # 11.16.0
npm ping                             # PONG 307ms  (registry reachable)
npm view playwright version          # 1.65.1
npm ls -g --depth=0                  # bun, pnpm only -> playwright not global
& "C:\Users\Raghu\AppData\Local\ms-playwright\chromium-1255\chrome-win64\chrome.exe" --version
                                    # Google Chrome for Testing 159.0.8154.6
npm run test --silent               # node --test -> tests 1, pass 1, fail 0, exit 0   (temp ESM probe)
```

### Planned commands (create in `package.json`; not yet runnable)

```powershell
npm install                                      # only runtime dep: playwright@1.65.1
npx playwright install chromium                  # expected no-op; revision 1255 already cached
npm run login -- --profile <name>                # headed, stealth applied, detects c_user cookie
npm run scrape -- --profile <name> --target <id> # JSONL + CSV + manifest
npm run daemon -- --config config.json           # 24/7 loop, watchdog, graceful shutdown
npm run stealth:check                            # JSON report, non-zero exit on failed probe
npm test                                         # node --test
```

**Build step: none** (plain ESM JavaScript, no TypeScript, no bundler).
**Lint step: none exists and none is required** — the mission allows only `playwright` as a runtime
dependency and there is no linter installed (global tree has only bun/pnpm). Do not invent an
`npm run lint`; if the builders want a syntax gate, `node --check <file>` per file is the zero-dependency
option (Node provides it; verified available as part of Node 24, though I did not run it per-file).

---

## 5. Verified runtime capability baseline (this is what the stealth code must beat)

I launched the cached browser through real Playwright **1.65.1** and measured the vanilla surface. These
are hard numbers the builders should code against, not guesses.

**Default launch (`headless: true`, no patches):**

```json
{"webdriver":true,"plugins":0,
 "ua":"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.8154.6 Safari/537.36",
 "platform":"Win32","chromeObj":"undefined","languages":["en-US"],"hc":16,"dm":null}
```

**Hardened launch (`--disable-blink-features=AutomationControlled`, `ignoreDefaultArgs:["--enable-automation"]`):**

```json
{"webdriver":false,"plugins":0,"ua":"...HeadlessChrome/159.0.8154.6...","chromeObj":"undefined",
 "platform":"Win32","languages":["en-US"],"hc":16}
```

Conclusions that directly shape module (a) BASE HARDENING:

- The two launch flags alone already make `navigator.webdriver === false` **natively** — no JS patch
  strictly needed for that key, but the suite should still normalise it (defence in depth, and
  `undefined` vs `false` is itself a tell).
- **`navigator.userAgent` still contains `HeadlessChrome/159.0.8154.6`** → must be rewritten; and because
  UA is rewritten, `navigator.userAgentData`/UA-CH must be made consistent with it (mission requirement —
  this is the exact reason it matters).
- **`navigator.plugins.length === 0` and `window.chrome === undefined`** → both must be synthesised, and
  plugins/mimeTypes must match the chosen UA.
- `navigator.hardwareConcurrency === 16`, `navigator.languages === ["en-US"]`, `platform === "Win32"` → the
  profile's declared values must override these coherently.
- Launch is fast and stable: ~793 ms cold, ~179 ms warm, persistent context ~239 ms.

**Graphics / canvas / audio / WebRTC (all available in headless — good news):**

```json
{"canvasLen":2786,
 "glVendor":null,"glRenderer":null,
 "dbg":{"v":"Google Inc. (Google)",
        "r":"ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)"},
 "glVersion":"WebGL 1.0 (OpenGL ES 2.0 Chromium)","supportedExtCount":35,"hasSwiftShaderExtName":false,
 "webgl2":true,"audioHashAccumulator":172.67164876164316,
 "hasRTC":"function","audioCtx":"function","offscreen":"function","toBlob":"function"}
CANVAS_SHA (stable) = 2af427af304e47c3
```

Facts the modules must handle — these are the highest-value findings in this report:

1. **`getParameter(37445)` and `getParameter(37446)` return `null` on this build**, while
   `getExtension('WEBGL_debug_renderer_info')` happily exposes
   `"Google Inc. (Google)"` / `"ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)"`.
   So (i) masking must make the raw enums return the profile strings instead of `null` (vanilla `null` is
   itself a fingerprint), and (ii) the extension path resolves to the **same numeric constants**
   (`ext.UNMASKED_VENDOR_WEBGL === 37445`, `UNMASKED_RENDERER_WEBGL === 37446`), so patching
   `getParameter` for 37445/37446 covers both — but the patched function must not break when the caller
   passes the extension object's constants or `null`-ish args.
2. **SwiftShader is only reachable through the renderer string here** — `getSupportedExtensions()` (35
   entries) contains **no** extension whose name matches `/swiftshader/i`. The mission's "no SwiftShader
   leakage anywhere in getSupportedExtensions paths" therefore needs an explicit renderer-string scrub,
   and a scan of extension *names* will not catch it.
3. Canvas and audio are fully functional and deterministic in headless (canvas dataURL 2786 chars; audio
   accumulator reproducible), so the canvas/audio noise modules and their stability tests are feasible
   headless without a GPU.
4. `WebGL2RenderingContext`, `OffscreenCanvas`, `OffscreenCanvasRenderingContext2D`, `toDataURL`,
   `toBlob`, `AnalyserNode`/`AudioBuffer` (via `OfflineAudioContext`) and `RTCPeerConnection` all exist —
   every surface named in the mission can actually be patched and tested.

**Plumbing verified for the scraper half (all real Playwright calls, exit 0):**

```json
{"initScriptOrdering":{"init":"ran","dom":"ran"},
 "routeInterceptedUrl":"http://fixture.test/api/graphql/?doc=probe",
 "graphqlBody":{"data":{"node":{"__typename":"User","id":"100001","name":"Probe Person"}}},
 "storageStateKeys":["cookies","origins"],"cookieCount":0,"hasCUserCookie":false,"persistentCtxMs":239}
```

- `chromium.launchPersistentContext(userDataDir, ...)` works, **239 ms**.
- `context.addInitScript` runs **before** page scripts (a page inline script already saw `__PROBE_INIT__`),
  so the stealth manager's ordering assumption holds — including on a persistent context.
- `context.route("**/api/graphql/**")` intercepts and `fulfill`s JSON with **zero network**, so the GraphQL
  entity walker and every extractor can be tested against local fixtures/mocks, satisfying the
  "do not hit facebook.com in tests" constraint.
- `context.storageState()` returns `{cookies, origins}` and `context.cookies()` is available → `c_user`
  cookie login detection and storageState backup export are both viable.

---

## 6. Conventions (established by the mission spec — greenfield, nothing to inherit)

- **Language/module system:** ESM JavaScript only (`"type": "module"`), `.js` files, **no TypeScript, no
  build step**, Node ≥ 24.
- **Layout:** `package.json`, `src/`, `tests/`, `fixtures/`, `config.example.json`, `README.md`, `.gitignore`.
- **Runtime dependency:** `playwright` only. No other runtime deps.
- **Tests:** `node --test` (built-in runner, discovered as `tests/**/*.test.js`-style files; verified
  working with ESM imports and `node:assert/strict`).
- **Artifacts to gitignore:** `profiles/`, `logs/`, `evidence/`, `out/`, `node_modules/`.
- **Secrets:** env/config only, never committed; `config.example.json` carries placeholders, real config
  stays local.
- **Stealth module contract:** each module is a **self-contained** `addInitScript` function, composed by a
  stealth manager, **idempotent** (guard flags, never double-patch), and every patch goes through one
  **centralised native-code preservation helper** (keeps `Function.prototype.toString` returning
  `"[native code]"`, and conceals itself). Deterministic per-session seed.
- **Naming:** not yet fixed by anything; kebab-case filenames under `src/stealth/`, `src/scraper/`,
  `src/daemon/` is the natural, low-friction choice. Decide once and hold it.
- **Session identity:** `session = profile + proxy + fingerprint`; persist the mapping; **never rotate a
  fingerprint mid-session**.
- **Output contract:** canonical JSONL + CSV export + run manifest; checkpoint/cursor per target; dedupe
  by entity `id`.

---

## 7. Key files a newcomer must read (ALL TO BE CREATED — none exists today)

Read in this order once the builders land them:

1. `package.json` — scripts (`login`, `scrape`, `daemon`, `stealth:check`, `test`), `"type": "module"`,
   pinned `playwright`.
2. `config.example.json` — the config contract: `profiles[]` (`name`, `userDataDir`, `fingerprint`
   {`gpuProfile`, `seed`, `canvasNoise`, `audioNoise`}, `proxy` {`server`, `username`, `password`},
   `allowedPublicIps[]`, rate limits, targets, quiet hours).
3. `src/stealth/manager.js` (name to be confirmed) — composition order, seed derivation, native-code
   helper, idempotency guard.
4. The four injection modules: base hardening, canvas, webgl, audio, webrtc.
5. `src/scraper/graphql-walker.js` and the extractors — entity normalisation/dedupe to the common record
   schema.
6. `src/daemon/supervisor.js` — cycle, backoff, watchdog heartbeat, challenge handling, shutdown.
7. `README.md` — install, login, scrape, daemon, config reference, per-injection explanation.
8. `.gitignore`, `config.example.json` — the secrets/artefact boundary.

(`.hackdev/PROJECT_MAP.md` — this file — is the orientation note; `MEMORY.md`/`PROGRESS.md` do not exist.)

---

## 8. Risks and open questions

**Environment / toolchain**

1. **Version pinning is load-bearing.** `playwright@1.65.1` ↔ chromium revision 1255 is the only cached
   pair; upgrading across a major re-downloads ~450 MB. Pin `~1.65.1` or accept the download.
2. **Headless WebGL is SwiftShader.** Masking `getParameter` fixes the *string* leak, but a "RTX 4060"
   renderer backed by SwiftShader still differs in timing, precision, `MAX_*` limits and
   `getExtension` behaviour. This is a **residual detection surface** nobody should claim is closed.
   For live production runs prefer a headed real-GPU launch; keep headless for `stealth:check`/tests.
3. **Path contains a space** — `E:\Facebook Account Scraper`. Quote carefully in npm scripts, `userDataDir`
   values and any `spawn`/`exec` calls. `node --test` with spaces in cwd should be fine but verify.
4. **Windows signals.** `SIGTERM` is not delivered to a console process on Windows the way it is on POSIX
   (Ctrl+C arrives as `SIGINT`; `SIGBREAK`/`SIGHUP` need explicit handling, and `taskkill` may bypass
   handlers). "Graceful SIGINT/SIGTERM" must be implemented as `SIGINT` + `SIGBREAK` plus an explicit
   checkpoint flush, or the daemon will lose state. This is unverified on this host — treat as a design
   requirement to test.
5. **PowerShell 5.1 is the shell.** No `&&`, no `??`; native-command stderr surfaces as `RemoteException`
   records (already seen with `git` and `npm notice` output). Scripts must be cmd/PS5.1-safe.
6. **23.1 GB free on `E:`**; each persistent profile directory is a full Chromium profile
   (tens–hundreds of MB). Rotation across many profiles plus `evidence/` screenshots can grow fast —
   add cleanup/retention.
7. **No proxy is configured on this host**, so proxy rotation, auth-proxy handshake and the
   `allowedPublicIps` WebRTC allow/deny path are **unverified end-to-end**. Builders must cover them
   with unit tests and mocked SDP/candidate fixtures, not live proxies.
8. **Windows Defender / AV behaviour** toward a persistent-automation daemon is **unverified**; I did not
   test it. Don't promise it.
9. **No git repository exists.** `git init` (and a first commit) is a builder decision; nothing to
   preserve, so no risk either way.
10. **Playwright CDN not exercised** — I only proved the npm registry is reachable and the browser is
    already cached. If a future step forces a browser download, the CDN path is untested.

**Product / correctness**

11. **Live Facebook is untestable by design.** All selectors, `/api/graphql/*` shapes, challenge pages and
    reaction/comment counts are assumptions until the operator runs it with a real account. Mitigation is
    exactly what the mission says: fixtures + mocks, DOM **and** GraphQL both, tolerant normalisation.
12. **Fingerprint stability vs. realism.** Keyed noise must be stable across repeated reads *within* a
    session but different across seeds; cache by content hash and guard against double application — a
    silent double-patch makes two reads of identical content disagree, which is itself a bot signal.
    Same trap for idempotency across `addInitScript` re-injection.
13. **Audio noise magnitude.** "< ~1e-7 float" may be below float32 resolution at large sample values and
    vanish; bound integer jitter for byte data separately. Verify the audio hash actually changes vs.
    vanilla (I recorded the vanilla accumulator `172.67164876164316` and canvas hash
    `2af427af304e47c3` as regression baselines).
14. **UA vs UA-CH consistency.** Rewriting `navigator.userAgent` without `navigator.userAgentData`
    produces a mismatch that is *worse* than the default. Gate it in `stealth:check`.
15. **Rate limiting correctness** (token bucket/hour, per-run budget, daily/hourly caps) and
    **checkpoint resume** are pure logic — cheap to unit test, expensive to get wrong in a 24/7 daemon.
16. **Compliance/abuse surface.** This tool drives a real logged-in account against a third-party service;
    account bans, ToS and local-law exposure are the operator's, and the README should say so plainly
    rather than imply safety.

---

## 9. Recommendation to the council

The workspace is empty, so **there is nothing to salvage and no stack decision to make**: build exactly
the mission's lean, mainstream shape — plain ESM on Node 24 with `playwright@1.65.1` pinned, `node --test`
for tests, zero build step, zero extra runtime dependencies.

Because the browser prerequisite is already satisfied and the test harness plus GraphQL interception are
proven to work offline, the build can proceed **fully against fixtures** with no network and no live
Facebook traffic — and `npm run stealth:check` can be validated immediately, since I already have the
vanilla baseline numbers to diff its report against (webdriver, `HeadlessChrome` UA, `plugins:0`,
`chrome:undefined`, `getParameter(37445)=null`, SwiftShader renderer string, canvas sha, audio accumulator).

---

## 10. Evidence log (commands run, observed results)

| Command | Observed result |
|---|---|
| `cmd /c "dir /a \"E:\Facebook Account Scraper\""` | `0 File(s), 2 Dir(s)`, listing empty, 24,752,148,480 bytes free |
| `(Get-ChildItem -Force -Recurse ...).Count` | `0` |
| `Test-Path` on 12 expected paths | all `False` |
| `git -C ... status` | `fatal: not a git repository` |
| `node --version` / `npm --version` | `v24.18.0` / `11.16.0` |
| `npm ping` | `PONG 307ms` |
| `npm view playwright version` | `1.65.1` |
| `npm view playwright@1.65.1 bin` | `{ playwright: 'cli.js' }` |
| `npm ls -g --depth=0` | `bun@1.4.4`, `pnpm@11.28.9` |
| `npm install playwright@1.65.1` (temp dir) | `added 2 packages in 2s`, exit 0, 2.3 s |
| `chrome.exe --version` (chromium-1255) | `Google Chrome for Testing 159.0.8154.6` |
| `browsers.json` @ playwright-core 1.65.1 | chromium rev **1255** / 159.0.8154.6; firefox 1572; ffmpeg 1013 |
| temp ESM probe `npm run test` → `node --test` | `tests 1 / pass 1 / fail 0`, exit 0 |
| Playwright probe 1 (default vs hardened) | `webdriver true→false`; UA keeps `HeadlessChrome`; `plugins 0`; `chrome undefined` |
| Playwright probe 2 (graphics) | WebGL1+2 OK, `getParameter(37445)=null`, debug-renderer = ANGLE/SwiftShader, canvas sha `2af427af304e47c3`, audio `172.67164876164316` |
| Playwright probe 3 (plumbing) | persistent ctx 239 ms, init script ran before page JS, graphql route fulfilled, storageState `{cookies,origins}` |
| Failed probe (my bug) | `page.evaluate` relative `fetch` from `about:blank` → `TypeError: Failed to parse URL`; fixed with absolute URL, exit 0. Recorded so nobody mistakes it for a stack failure. |

All Playwright probes ran in `%TEMP%\map_probe_pw` against a throwaway profile directory; **the project
directory was never written to**.

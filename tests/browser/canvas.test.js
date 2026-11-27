/**
 * Browser tests for the canvas fingerprint injection (`src/stealth/canvas.js`, mission item E5b).
 *
 * What is proven here, in a real headless Chromium:
 *   1. every surface is patched exactly once, keeps a native-looking source/shape, and a second
 *      injection of the same composed script changes nothing (`applied('canvas')` guard);
 *   2. `toDataURL` / `toBlob` / `OffscreenCanvas.convertToBlob` are byte-stable within a session,
 *      identical for two bitmaps with the same content, and reproduce after a browser restart;
 *   3. a different seed produces different output;
 *   4. the encoded PNG is a clean render plus a per-channel delta in {0, +-1, +-2} (alpha
 *      untouched, image not blank) - asserted by decoding both PNGs in Node with a small,
 *      dependency-free decoder, so the comparison is on real pixels rather than on what the page
 *      claims;
 *   5. `getImageData` returns a perturbed `ImageData` copy of the same size, is idempotent across
 *      calls, does not mutate the canvas, and its deltas against vanilla are bounded;
 *   6. a cross-origin (tainted) canvas keeps native `SecurityError` semantics and does not poison
 *      the scratch bitmap used for later, clean canvases;
 *   7. `fingerprint.canvasNoise: false` installs nothing and is byte-identical to a vanilla browser.
 *
 * No test leaves the machine: `withStealthBrowser` installs the tripwire, and each test asserts it.
 * The taint fixture serves two loopback origins (a page and an image on different ports), which is
 * the only way to produce a genuinely tainted canvas without network access.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import zlib from 'node:zlib';

import { loadBuiltinModules, listStealthModules } from '../../src/stealth/manager.js';
import { CANVAS_PROBE_SCENE, canvasFingerprintProbe } from '../../src/stealth/canvas.js';
import { assertNoExternalRequests, withStealthBrowser } from '../helpers/stealth-browser.js';

// The composed script can only contain a registered module; register the built-in canvas module.
// `only: ['canvas']` keeps this file independent from the other injection modules.
await loadBuiltinModules({ only: ['canvas'] });

/** Delta alphabet the injection is allowed to produce. */
const ALLOWED_DELTAS = new Set([0, 1, -1, 2, -2]);

/**
 * Page-side scene builder, serialized into every context through `new Function`, so the stealth and
 * the vanilla run draw bit-identical content. Opaque background first, so every pixel ends with
 * alpha 255 and the PNG round-trip is lossless for RGB.
 */
const SCENE_BUILDER_SOURCE = `function buildSceneCanvas(width, height) {
  const w = width || 320;
  const h = height || 160;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('no 2d context');
  ctx.fillStyle = '#0b1220';
  ctx.fillRect(0, 0, w, h);
  const gradient = ctx.createLinearGradient(0, 0, w, h);
  gradient.addColorStop(0, '#e11d48');
  gradient.addColorStop(0.5, '#22d3ee');
  gradient.addColorStop(1, '#a3e635');
  ctx.fillStyle = gradient;
  ctx.fillRect(12, 12, 140, 60);
  ctx.globalAlpha = 0.7;
  ctx.fillStyle = '#f59e0b';
  ctx.beginPath();
  ctx.arc(150, 100, 42, 0, Math.PI * 1.6);
  ctx.fill();
  ctx.globalAlpha = 1;
  ctx.strokeStyle = '#f8fafc';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(10, 138);
  ctx.bezierCurveTo(90, 40, 240, 150, 310, 30);
  ctx.stroke();
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 17px sans-serif';
  ctx.fillText('Cwm fjordbank 0123', 16, 118);
  ctx.fillStyle = '#111827';
  ctx.fillRect(200, 70, 60, 34);
  ctx.fillStyle = '#e2e8f0';
  ctx.fillRect(30, 90, 70, 40);
  return canvas;
}`;

/** Page-side base64 of a byte array, so Node hashes/decodes the bytes instead of trusting the page. */
function base64OfBytesSource() {
  return `function base64OfBytes(bytes) {
    let out = '';
    const step = 8192;
    for (let offset = 0; offset < bytes.length; offset += step) {
      out += String.fromCharCode.apply(null, bytes.subarray(offset, Math.min(bytes.length, offset + step)));
    }
    return btoa(out);
  }`;
}

/** Render the canonical scene in `page` and return its `toDataURL('image/png')` output. */
async function renderScene(page) {
  return page.evaluate((source) => {
    const build = new Function(`${source}\nreturn buildSceneCanvas;`)();
    return build(320, 160).toDataURL('image/png');
  }, SCENE_BUILDER_SOURCE);
}

/** Base64 payload of a `data:` URL. */
function dataUrlPayload(dataUrl) {
  assert.match(dataUrl, /^data:image\/png;base64,/, 'expected a PNG data URL');
  return Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
}

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/**
 * Minimal, dependency-free PNG decoder (bit depth 8, non-interlaced, colour types 0/2/4/6).
 * Chromium's canvas encoder emits exactly that subset.
 */
function decodePng(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
  assert.ok(buffer.length > 8, 'PNG is too short');
  assert.equal(buffer.readUInt32BE(0), 0x89504e47, 'PNG signature');
  assert.equal(buffer.readUInt32BE(4), 0x0d0a1a0a, 'PNG signature');
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    const chunk = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      bitDepth = chunk[8];
      colorType = chunk[9];
      interlace = chunk[12];
    } else if (type === 'IDAT') {
      idat.push(chunk);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }
  assert.ok(width > 0 && height > 0, 'PNG has no IHDR');
  assert.equal(bitDepth, 8, `unsupported PNG bit depth ${bitDepth}`);
  assert.equal(interlace, 0, 'interlaced PNGs are not supported');
  const channelsByType = { 0: 1, 2: 3, 4: 2, 6: 4 };
  const channels = channelsByType[colorType];
  assert.ok(channels, `unsupported PNG colour type ${colorType}`);
  assert.ok(idat.length > 0, 'PNG has no IDAT');
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  assert.equal(raw.length, height * (stride + 1), 'unexpected IDAT size');
  const data = Buffer.alloc(width * height * channels);
  let position = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[position];
    position += 1;
    const row = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const value = raw[position + x];
      const left = x >= channels ? data[row + x - channels] : 0;
      const up = y > 0 ? data[row - stride + x] : 0;
      const upLeft = x >= channels && y > 0 ? data[row - stride + x - channels] : 0;
      let reconstructed;
      switch (filter) {
        case 0:
          reconstructed = value;
          break;
        case 1:
          reconstructed = value + left;
          break;
        case 2:
          reconstructed = value + up;
          break;
        case 3:
          reconstructed = value + ((left + up) >> 1);
          break;
        case 4: {
          const estimate = left + up - upLeft;
          const distanceLeft = Math.abs(estimate - left);
          const distanceUp = Math.abs(estimate - up);
          const distanceUpLeft = Math.abs(estimate - upLeft);
          const predictor =
            distanceLeft <= distanceUp && distanceLeft <= distanceUpLeft
              ? left
              : distanceUp <= distanceUpLeft
                ? up
                : upLeft;
          reconstructed = value + predictor;
          break;
        }
        default:
          throw new Error(`unsupported PNG filter ${filter}`);
      }
      data[row + x] = reconstructed & 0xff;
    }
    position += stride;
  }
  return { width, height, channels, data };
}

/** RGBA of one pixel, filling alpha 255 for colour types without an alpha channel. */
function pixelAt(image, x, y) {
  const index = (y * image.width + x) * image.channels;
  if (image.channels === 1) return [image.data[index], image.data[index], image.data[index], 255];
  if (image.channels === 2) return [image.data[index], image.data[index], image.data[index], image.data[index + 1]];
  if (image.channels === 3) return [image.data[index], image.data[index + 1], image.data[index + 2], 255];
  return [image.data[index], image.data[index + 1], image.data[index + 2], image.data[index + 3]];
}

/** The image must be a real picture: many distinct colours and not (mostly) transparent. */
function assertNotBlank(image, label) {
  const colours = new Set();
  let transparent = 0;
  const total = image.width * image.height;
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      const [r, g, b, a] = pixelAt(image, x, y);
      if (a === 0) transparent += 1;
      colours.add(`${r},${g},${b},${a}`);
    }
  }
  assert.ok(colours.size > 100, `${label}: only ${colours.size} distinct colours`);
  assert.ok(transparent < total * 0.1, `${label}: ${transparent}/${total} pixels are transparent`);
}

/**
 * Per-channel comparison of two same-size images.
 * @returns {{ deltas: number[], changed: number, total: number, alphaMismatch: number }}
 */
function compareImages(noisy, clean) {
  assert.equal(noisy.width, clean.width, 'width');
  assert.equal(noisy.height, clean.height, 'height');
  const deltas = new Set();
  let changed = 0;
  let total = 0;
  let alphaMismatch = 0;
  for (let y = 0; y < clean.height; y += 1) {
    for (let x = 0; x < clean.width; x += 1) {
      const a = pixelAt(noisy, x, y);
      const b = pixelAt(clean, x, y);
      for (let channel = 0; channel < 3; channel += 1) {
        const delta = a[channel] - b[channel];
        deltas.add(delta);
        total += 1;
        if (delta !== 0) changed += 1;
      }
      if (a[3] !== b[3]) alphaMismatch += 1;
    }
  }
  return { deltas: [...deltas].sort((left, right) => left - right), changed, total, alphaMismatch };
}

// --- taint fixture: two loopback origins, so a cross-origin image really taints a canvas ----------

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let index = 0; index < buffer.length; index += 1) {
    crc ^= buffer[index];
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, checksum]);
}

/** A real RGBA PNG (opaque red/violet pixels), written by hand so the fixture needs no dependency. */
function tinyPng(width = 4, height = 4) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // colour type RGBA
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = y * stride + 1 + x * 4;
      raw[offset] = 0xe0;
      raw[offset + 1] = 0x30;
      raw[offset + 2] = 0x60;
      raw[offset + 3] = 0xff;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

test('canvas module is loadable, installs exactly once and keeps native-looking surfaces', async () => {
  assert.ok(
    listStealthModules().some((module) => module.name === 'canvas'),
    'the canvas module must register through loadBuiltinModules()',
  );

  const { report, vanilla } = await withStealthBrowser(
    { seed: 'canvas-install-seed', modules: ['canvas'] },
    async ({ page, tripwire, script }) => {
      const patchedReport = await page.evaluate(
        ({ scriptSource, sceneSource, helperSource }) => {
          const helpers = new Function(`${sceneSource}\n${helperSource}\nreturn { buildSceneCanvas, base64OfBytes };`)();
          const S = window.__fbStealth;
          const canvas = helpers.buildSceneCanvas(64, 64);
          const encodedBefore = canvas.toDataURL();
          const patchedFunction = HTMLCanvasElement.prototype.toDataURL;
          const result = {
            kernel: !!S,
            labels: S.appliedLabels().slice(),
            appliedCount: S.appliedCount(),
            errors: S.errors.slice(),
            patched: {
              toDataURL: S.isPatched(HTMLCanvasElement.prototype.toDataURL),
              toBlob: S.isPatched(HTMLCanvasElement.prototype.toBlob),
              getImageData: S.isPatched(CanvasRenderingContext2D.prototype.getImageData),
              convertToBlob:
                typeof OffscreenCanvas === 'function' ? S.isPatched(OffscreenCanvas.prototype.convertToBlob) : null,
              offscreenGetImageData:
                typeof OffscreenCanvasRenderingContext2D === 'function'
                  ? S.isPatched(OffscreenCanvasRenderingContext2D.prototype.getImageData)
                  : null,
            },
            sources: {
              toDataURL: HTMLCanvasElement.prototype.toDataURL.toString(),
              toBlob: HTMLCanvasElement.prototype.toBlob.toString(),
              getImageData: CanvasRenderingContext2D.prototype.getImageData.toString(),
            },
            shapes: {
              toDataURL: {
                name: HTMLCanvasElement.prototype.toDataURL.name,
                length: HTMLCanvasElement.prototype.toDataURL.length,
                hasOwnPrototype: Object.prototype.hasOwnProperty.call(
                  HTMLCanvasElement.prototype.toDataURL,
                  'prototype',
                ),
                constructible: (() => {
                  try {
                    // A real WebIDL method is not a constructor; a plain wrapper would be.
                    new HTMLCanvasElement.prototype.toDataURL();
                    return true;
                  } catch {
                    return false;
                  }
                })(),
              },
              getImageData: {
                name: CanvasRenderingContext2D.prototype.getImageData.name,
                length: CanvasRenderingContext2D.prototype.getImageData.length,
              },
            },
          };

          // Init scripts really do run again on every navigation; running the composed script twice
          // must leave one patch and one label.
          (0, eval)(scriptSource);
          (0, eval)(scriptSource);

          result.afterReinjection = {
            labels: S.appliedLabels().slice(),
            appliedCount: S.appliedCount(),
            sameFunction: patchedFunction === HTMLCanvasElement.prototype.toDataURL,
            encodedUnchanged: encodedBefore === canvas.toDataURL(),
            errors: S.errors.slice(),
          };
          return result;
        },
        { scriptSource: script, sceneSource: SCENE_BUILDER_SOURCE, helperSource: base64OfBytesSource() },
      );

      const vanillaShapes = await page.evaluate(() => ({
        toDataURL: {
          name: HTMLCanvasElement.prototype.toDataURL.name,
          length: HTMLCanvasElement.prototype.toDataURL.length,
          hasOwnPrototype: Object.prototype.hasOwnProperty.call(HTMLCanvasElement.prototype.toDataURL, 'prototype'),
        },
        getImageData: {
          name: CanvasRenderingContext2D.prototype.getImageData.name,
          length: CanvasRenderingContext2D.prototype.getImageData.length,
        },
      }));

      assertNoExternalRequests(tripwire);
      return { report: patchedReport, vanilla: vanillaShapes };
    },
  );

  assert.equal(report.kernel, true);
  assert.deepEqual(report.labels, ['canvas']);
  assert.equal(report.appliedCount, 1);
  assert.deepEqual(report.errors, []);
  for (const [surface, patched] of Object.entries(report.patched)) {
    assert.equal(patched, true, `${surface} must be patched`);
  }

  for (const [surface, source] of Object.entries(report.sources)) {
    assert.match(source, /^function \w+\(\) \{ \[native code\] \}$/, `${surface} source must look native`);
  }

  // Shape parity with the real browser methods (measured in the same Chromium through the page's
  // own prototypes after the injection, then compared with the expected WebIDL shape).
  assert.equal(report.shapes.toDataURL.name, vanilla.toDataURL.name);
  assert.equal(report.shapes.toDataURL.length, vanilla.toDataURL.length);
  assert.equal(report.shapes.getImageData.name, vanilla.getImageData.name);
  assert.equal(report.shapes.getImageData.length, vanilla.getImageData.length);
  assert.equal(report.shapes.toDataURL.hasOwnPrototype, vanilla.toDataURL.hasOwnPrototype);
  assert.equal(report.shapes.toDataURL.hasOwnPrototype, false);
  assert.equal(report.shapes.toDataURL.constructible, false);

  // Second injection: still one label, one patch, identical output, no errors.
  assert.deepEqual(report.afterReinjection.labels, ['canvas']);
  assert.equal(report.afterReinjection.appliedCount, 1);
  assert.equal(report.afterReinjection.sameFunction, true, 'the patch must not be wrapped twice');
  assert.equal(report.afterReinjection.encodedUnchanged, true);
  assert.deepEqual(report.afterReinjection.errors, []);
});

test('canvas reads are byte-stable within a session (toDataURL, toBlob, OffscreenCanvas)', async () => {
  const report = await withStealthBrowser(
    { seed: 'canvas-stable-seed', modules: ['canvas'] },
    async ({ page, tripwire }) => {
      const data = await page.evaluate(
        async ({ sceneSource, helperSource }) => {
          const helpers = new Function(`${sceneSource}\n${helperSource}\nreturn { buildSceneCanvas, base64OfBytes };`)();
          const build = helpers.buildSceneCanvas;
          const base64OfBytes = helpers.base64OfBytes;
          const canvas = build(320, 160);
          const first = canvas.toDataURL('image/png');
          const second = canvas.toDataURL('image/png');
          const third = canvas.toDataURL('image/png');
          // A separate bitmap with identical content: the noise is keyed by content, not identity.
          const twin = build(320, 160).toDataURL('image/png');
          const encodeBlob = (target) => new Promise((resolve) => target.toBlob(resolve, 'image/png'));
          const blobToBase64 = async (blob) => base64OfBytes(new Uint8Array(await blob.arrayBuffer()));
          const blobFirst = await blobToBase64(await encodeBlob(canvas));
          const blobSecond = await blobToBase64(await encodeBlob(canvas));

          let offscreen = { supported: false };
          if (typeof OffscreenCanvas === 'function') {
            try {
              const off = new OffscreenCanvas(160, 80);
              const offscreenContext = off.getContext('2d');
              offscreenContext.fillStyle = '#0f3460';
              offscreenContext.fillRect(0, 0, 160, 80);
              offscreenContext.fillStyle = '#e94560';
              offscreenContext.beginPath();
              offscreenContext.arc(80, 40, 24, 0, Math.PI * 2);
              offscreenContext.fill();
              const offFirst = await off.convertToBlob({ type: 'image/png' });
              const offSecond = await off.convertToBlob({ type: 'image/png' });
              const readFirst = offscreenContext.getImageData(0, 0, 160, 80);
              const firstBytes = base64OfBytes(new Uint8Array(readFirst.data));
              readFirst.data[0] = 7;
              const readSecond = offscreenContext.getImageData(0, 0, 160, 80);
              offscreen = {
                supported: true,
                blobFirst: await blobToBase64(offFirst),
                blobSecond: await blobToBase64(offSecond),
                readFirst: firstBytes,
                readSecond: base64OfBytes(new Uint8Array(readSecond.data)),
                tag: Object.prototype.toString.call(readFirst),
                isInstance: readFirst instanceof ImageData,
                dims: [readFirst.width, readFirst.height],
              };
            } catch (err) {
              offscreen = { supported: false, error: String(err && err.message) };
            }
          }
          return { first, second, third, twin, blobFirst, blobSecond, offscreen };
        },
        { sceneSource: SCENE_BUILDER_SOURCE, helperSource: base64OfBytesSource() },
      );
      assertNoExternalRequests(tripwire);
      return data;
    },
  );

  assert.equal(report.first, report.second, 'two toDataURL calls on one canvas must be identical');
  assert.equal(report.second, report.third, 'a third read must stay identical');
  assert.equal(report.twin, report.first, 'identical content must produce identical noise');
  assert.equal(report.blobFirst, report.blobSecond, 'toBlob must be stable');

  // The blob and the data URL encode the same noisy bitmap, so their pixels agree exactly.
  const blobPixels = decodePng(Buffer.from(report.blobFirst, 'base64'));
  const urlPixels = decodePng(dataUrlPayload(report.first));
  const blobVsUrl = compareImages(blobPixels, urlPixels);
  assert.deepEqual(blobVsUrl.deltas, [0], 'toBlob and toDataURL must encode the same pixels');
  assertNotBlank(blobPixels, 'toBlob image');

  if (report.offscreen.supported) {
    assert.equal(report.offscreen.blobFirst, report.offscreen.blobSecond, 'convertToBlob must be stable');
    assert.equal(report.offscreen.readFirst, report.offscreen.readSecond, 'offscreen getImageData must be stable');
    assert.equal(report.offscreen.tag, '[object ImageData]');
    assert.equal(report.offscreen.isInstance, true);
    assert.deepEqual(report.offscreen.dims, [160, 80]);
    assertNotBlank(decodePng(Buffer.from(report.offscreen.blobFirst, 'base64')), 'offscreen blob');
  }
});

test('noise is bounded and non-blank, depends on the seed, and reproduces across pages and restarts', async () => {
  const capture = (seed) =>
    withStealthBrowser({ seed, modules: ['canvas'] }, async ({ page, context, tripwire }) => {
      const primary = await renderScene(page);
      const probe = await page.evaluate(canvasFingerprintProbe);
      const extraPage = await context.newPage();
      const secondary = await renderScene(extraPage);
      await extraPage.close();
      assertNoExternalRequests(tripwire);
      return { primary, secondary, probe };
    });

  const firstRun = await capture('canvas-seed-A');
  const restarted = await capture('canvas-seed-A');
  const otherSeed = await capture('canvas-seed-B');
  const vanilla = await withStealthBrowser({ stealth: false }, async ({ page, tripwire }) => {
    const url = await renderScene(page);
    const probe = await page.evaluate(canvasFingerprintProbe);
    assertNoExternalRequests(tripwire);
    return { url, probe };
  });

  // Reproducibility: two pages of one session, and the same seed after a browser restart.
  assert.equal(firstRun.primary, firstRun.secondary, 'two pages with the same seed must agree');
  assert.equal(firstRun.primary, restarted.primary, 'the same seed must reproduce after a restart');
  // Seed sensitivity.
  assert.notEqual(firstRun.primary, otherSeed.primary, 'a different seed must produce a different bitmap');
  assert.notEqual(firstRun.primary, vanilla.url, 'the injection must change the fingerprint');

  // Pixel-level: clean render plus a per-channel delta within {0, +-1, +-2}, alpha untouched.
  const noisyImage = decodePng(dataUrlPayload(firstRun.primary));
  const cleanImage = decodePng(dataUrlPayload(vanilla.url));
  assertNotBlank(cleanImage, 'vanilla render');
  assertNotBlank(noisyImage, 'noisy render');
  const difference = compareImages(noisyImage, cleanImage);
  const unexpected = difference.deltas.filter((delta) => !ALLOWED_DELTAS.has(delta));
  assert.deepEqual(unexpected, [], `deltas outside {-2..+2}: ${unexpected.join(',')}`);
  assert.ok(
    difference.changed > difference.total * 0.3,
    `only ${difference.changed}/${difference.total} channels were perturbed`,
  );
  assert.equal(difference.alphaMismatch, 0, 'alpha must never be touched');
  assert.notEqual(sha256Hex(noisyImage.data), sha256Hex(cleanImage.data), 'the noisy image must differ');

  // The shared probe scene (used by stealth:check) sees the same properties.
  assert.equal(firstRun.probe.ok, true);
  assert.equal(firstRun.probe.scene, CANVAS_PROBE_SCENE);
  assert.equal(vanilla.probe.ok, true);
  assert.equal(firstRun.probe.dataUrl, restarted.probe.dataUrl, 'the probe must be reproducible');
  assert.notEqual(firstRun.probe.dataUrl, otherSeed.probe.dataUrl, 'the probe must follow the seed');
  assert.notEqual(firstRun.probe.dataUrl, vanilla.probe.dataUrl, 'the probe must see the injection');
  const probeNoisy = decodePng(dataUrlPayload(firstRun.probe.dataUrl));
  const probeClean = decodePng(dataUrlPayload(vanilla.probe.dataUrl));
  const probeDifference = compareImages(probeNoisy, probeClean);
  assert.deepEqual(
    probeDifference.deltas.filter((delta) => !ALLOWED_DELTAS.has(delta)),
    [],
    'probe deltas must stay bounded',
  );
  assert.equal(probeDifference.alphaMismatch, 0);
  assert.ok(probeDifference.changed > 0, 'the probe must be perturbed');
});

test('getImageData returns a bounded, idempotent perturbed copy and never mutates the canvas', async () => {
  const readImageData = ({ sceneSource, helperSource }) => {
    const helpers = new Function(`${sceneSource}\n${helperSource}\nreturn { buildSceneCanvas, base64OfBytes };`)();
    const canvas = helpers.buildSceneCanvas(320, 160);
    const context = canvas.getContext('2d');
    const encodedBefore = canvas.toDataURL('image/png');
    const first = context.getImageData(0, 0, canvas.width, canvas.height);
    const firstBytes = helpers.base64OfBytes(new Uint8Array(first.data));
    const tag = Object.prototype.toString.call(first);
    const isInstance = first instanceof ImageData;
    const dims = [first.width, first.height];
    let alphaAllOpaque = true;
    for (let index = 3; index < first.data.length; index += 4) {
      if (first.data[index] !== 255) {
        alphaAllOpaque = false;
        break;
      }
    }
    // A caller mutating the returned object must not affect the canvas or later reads.
    first.data[0] = 7;
    first.data[1] = 7;
    first.data[2] = 7;
    const second = context.getImageData(0, 0, canvas.width, canvas.height);
    const secondBytes = helpers.base64OfBytes(new Uint8Array(second.data));
    const encodedAfter = canvas.toDataURL('image/png');
    return {
      encodedBefore,
      encodedAfter,
      firstBytes,
      secondBytes,
      tag,
      isInstance,
      dims,
      alphaAllOpaque,
      distinctObjects: first !== second,
      canvasSize: [canvas.width, canvas.height],
    };
  };

  const stealth = await withStealthBrowser(
    { seed: 'canvas-read-seed', modules: ['canvas'] },
    async ({ page, tripwire }) => {
      const result = await page.evaluate(readImageData, {
        sceneSource: SCENE_BUILDER_SOURCE,
        helperSource: base64OfBytesSource(),
      });
      assertNoExternalRequests(tripwire);
      return result;
    },
  );
  const vanilla = await withStealthBrowser({ stealth: false }, async ({ page, tripwire }) => {
    const result = await page.evaluate(readImageData, {
      sceneSource: SCENE_BUILDER_SOURCE,
      helperSource: base64OfBytesSource(),
    });
    assertNoExternalRequests(tripwire);
    return result;
  });

  // Contract of the patched method.
  assert.deepEqual(stealth.dims, stealth.canvasSize, 'the copy keeps the requested size');
  assert.equal(stealth.tag, '[object ImageData]');
  assert.equal(stealth.isInstance, true, 'a real ImageData must be returned');
  assert.equal(stealth.alphaAllOpaque, true, 'alpha must be preserved');
  assert.equal(stealth.distinctObjects, true, 'each read returns a fresh ImageData');
  assert.equal(stealth.firstBytes, stealth.secondBytes, 'repeated reads must be byte-identical');
  assert.equal(
    stealth.encodedBefore,
    stealth.encodedAfter,
    'the canvas must not be mutated by getImageData (nor by mutating the returned copy)',
  );

  // Bounded perturbation against the vanilla read of the same scene.
  const noisy = Buffer.from(stealth.firstBytes, 'base64');
  const clean = Buffer.from(vanilla.firstBytes, 'base64');
  assert.equal(vanilla.tag, '[object ImageData]');
  assert.equal(noisy.length, clean.length, 'same pixel buffer size');
  assert.notEqual(sha256Hex(noisy), sha256Hex(clean), 'the read must be perturbed');
  const deltas = new Set();
  let changed = 0;
  let total = 0;
  let alphaMismatch = 0;
  for (let index = 0; index < noisy.length; index += 4) {
    for (let channel = 0; channel < 3; channel += 1) {
      const delta = noisy[index + channel] - clean[index + channel];
      deltas.add(delta);
      total += 1;
      if (delta !== 0) changed += 1;
    }
    if (noisy[index + 3] !== clean[index + 3]) alphaMismatch += 1;
  }
  assert.deepEqual(
    [...deltas].filter((delta) => !ALLOWED_DELTAS.has(delta)),
    [],
    'read deltas must stay within +-2',
  );
  assert.ok(changed > total * 0.3, `only ${changed}/${total} channels were perturbed`);
  assert.equal(alphaMismatch, 0, 'alpha must be identical to vanilla');
});

test('a cross-origin (tainted) canvas keeps native SecurityError semantics and recovers', async () => {
  const fixture = tinyPng(4, 4);
  // Self-check the fixture with the same decoder the assertions rely on.
  const decodedFixture = decodePng(fixture);
  assert.equal(decodedFixture.width, 4);
  assert.equal(decodedFixture.height, 4);
  assert.deepEqual(pixelAt(decodedFixture, 0, 0), [0xe0, 0x30, 0x60, 0xff]);

  const imageServer = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
    response.end(fixture);
  });
  const pageServer = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end('<!doctype html><meta charset="utf-8"><title>canvas taint fixture</title><body></body>');
  });

  try {
    const imagePort = await listen(imageServer);
    const pagePort = await listen(pageServer);

    const report = await withStealthBrowser(
      { seed: 'canvas-taint-seed', modules: ['canvas'] },
      async ({ page, tripwire }) => {
        await page.goto(`http://127.0.0.1:${pagePort}/`);
        const result = await page.evaluate(
          async ({ imageUrl, sceneSource }) => {
            const build = new Function(`${sceneSource}\nreturn buildSceneCanvas;`)();
            // A clean read first: this is the content that must still work after the taint attempt.
            const cleanBefore = build(96, 96).toDataURL('image/png');

            const image = new Image();
            const loaded = await new Promise((resolve) => {
              image.onload = () => resolve('loaded');
              image.onerror = () => resolve('error');
              image.src = imageUrl;
            });
            if (loaded !== 'loaded') return { loaded };

            const tainted = document.createElement('canvas');
            tainted.width = 40;
            tainted.height = 40;
            const taintedContext = tainted.getContext('2d');
            taintedContext.drawImage(image, 0, 0);

            let toDataUrlError = null;
            try {
              tainted.toDataURL('image/png');
            } catch (err) {
              toDataUrlError = err && err.name;
            }
            let imageDataError = null;
            try {
              taintedContext.getImageData(0, 0, 40, 40);
            } catch (err) {
              imageDataError = err && err.name;
            }
            // toBlob either throws SecurityError or calls back with null; either way it is the
            // native behaviour, because the wrapper delegates when it cannot read the pixels.
            let toBlobOutcome = 'no-call';
            try {
              toBlobOutcome = await new Promise((resolve) => {
                const timer = setTimeout(() => resolve('timeout'), 2000);
                try {
                  tainted.toBlob(
                    (blob) => {
                      clearTimeout(timer);
                      resolve(blob ? 'blob' : 'null');
                    },
                    'image/png',
                  );
                } catch (err) {
                  clearTimeout(timer);
                  resolve(`throw:${err && err.name}`);
                }
              });
            } catch (err) {
              toBlobOutcome = `outer-throw:${err && err.name}`;
            }

            const cleanAfter = build(96, 96).toDataURL('image/png');
            return {
              loaded,
              toDataUrlError,
              imageDataError,
              toBlobOutcome,
              cleanBefore,
              cleanAfter,
              errors: window.__fbStealth.errors.slice(),
            };
          },
          { imageUrl: `http://127.0.0.1:${imagePort}/pixel.png`, sceneSource: SCENE_BUILDER_SOURCE },
        );
        assertNoExternalRequests(tripwire);
        return result;
      },
    );

    assert.equal(report.loaded, 'loaded', 'the fixture image must load from loopback');
    assert.equal(report.toDataUrlError, 'SecurityError', 'native SecurityError must survive the wrapper');
    assert.equal(report.imageDataError, 'SecurityError', 'getImageData must throw like vanilla');
    assert.match(report.toBlobOutcome, /^(null|throw:SecurityError)$/, 'toBlob must keep native semantics');
    // The tainted scratch must be discarded, so a clean canvas afterwards is unaffected.
    assert.equal(report.cleanBefore, report.cleanAfter, 'a tainted canvas must not poison later reads');
    assert.deepEqual(report.errors, [], 'a tainted canvas is page behaviour, not a module failure');
  } finally {
    await new Promise((resolve) => imageServer.close(resolve));
    await new Promise((resolve) => pageServer.close(resolve));
  }
});

test('fingerprint.canvasNoise:false installs nothing and matches a vanilla browser', async () => {
  const off = await withStealthBrowser(
    { seed: 'canvas-off-seed', modules: ['canvas'], canvasNoise: false },
    async ({ page, tripwire }) => {
      const report = await page.evaluate((source) => {
        const S = window.__fbStealth;
        const build = new Function(`${source}\nreturn buildSceneCanvas;`)();
        return {
          kernel: !!S,
          labels: S.appliedLabels().slice(),
          errors: S.errors.slice(),
          patched: {
            toDataURL: S.isPatched(HTMLCanvasElement.prototype.toDataURL),
            toBlob: S.isPatched(HTMLCanvasElement.prototype.toBlob),
            getImageData: S.isPatched(CanvasRenderingContext2D.prototype.getImageData),
          },
          url: build(320, 160).toDataURL('image/png'),
        };
      }, SCENE_BUILDER_SOURCE);
      assertNoExternalRequests(tripwire);
      return report;
    },
  );

  const vanilla = await withStealthBrowser({ stealth: false }, async ({ page, tripwire }) => {
    const url = await renderScene(page);
    assertNoExternalRequests(tripwire);
    return url;
  });

  assert.equal(off.kernel, true, 'the kernel is still installed; only the canvas module is off');
  assert.deepEqual(off.labels, ['canvas'], 'the module runs but installs nothing');
  assert.deepEqual(off.errors, []);
  assert.deepEqual(off.patched, { toDataURL: false, toBlob: false, getImageData: false });
  assert.equal(off.url, vanilla, 'canvasNoise:false must be byte-identical to vanilla');
});

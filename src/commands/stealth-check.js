/**
 * stealth:check — fingerprint probe from a headless browser.
 *
 * Exits non-zero when any probe fails; prints a JSON report that the CI gate consumes.
 */
import { chromium } from 'playwright';

import { loadBuiltinModules, buildStealthContext, buildStealthScript, applyStealth, STEALTH_MODULE_NAMES } from '../stealth/manager.js';
import { WEBGL_FORBIDDEN_PATTERN } from '../stealth/webgl.js';
import { launchStealthBrowser } from '../stealth/launch.js';

/**
 * @param {object} ctx CLI context
 * @returns {Promise<number>} process exit code
 */
export async function run(ctx) {
  const { config, logger, json, profile } = ctx;

  const profileName = profile?.name ?? 'primary';
  logger.info('starting stealth probe', { profile: profileName });

  const session = { profile, fingerprint: profile?.fingerprint, seed: profile?.fingerprint?.seed };
  const stealthContext = buildStealthContext(session);

  const { browser, context, close, modules, missingModules, scriptHash } = await launchStealthBrowser(session, {
    headless: true,
    stealth: true,
  });

  const page = await context.newPage();
  let stealthReport = null;

  try {
    // Navigate to a simple page that loads quickly
    await page.goto('about:blank', { waitUntil: 'load' });

    // ==== BASE ====
    const baseReport = await page.evaluate(() => {
      const kernel = window.__fbStealth;
      const nav = navigator;
      const screen = window.screen;
      const plugins = nav.plugins || [];
      const mimeTypes = nav.mimeTypes || [];
      const chrome = window.chrome || {};

      return {
        webdriver: nav.webdriver,
        userAgent: nav.userAgent,
        platform: nav.platform,
        languages: nav.languages,
        language: nav.language,
        hardwareConcurrency: nav.hardwareConcurrency,
        deviceMemory: nav.deviceMemory,
        screen: {
          width: screen.width,
          height: screen.height,
          availWidth: screen.availWidth,
          availHeight: screen.availHeight,
          colorDepth: screen.colorDepth,
          pixelDepth: screen.pixelDepth,
          devicePixelRatio: window.devicePixelRatio,
        },
        maxTouchPoints: nav.maxTouchPoints,
        cookieEnabled: nav.cookieEnabled,
        plugins: Array.from(plugins).map((p) => ({ name: p.name, filename: p.filename, description: p.description })),
        mimeTypes: Array.from(mimeTypes).map((m) => ({ type: m.type, suffixes: m.suffixes, description: m.description })),
        chrome: {
          loadTimes: typeof chrome.loadTimes === 'function',
          csi: typeof chrome.csi === 'function',
          app: !!chrome.app,
          runtime: !!chrome.runtime,
        },
        userAgentData: nav.userAgentData ? {
          brands: nav.userAgentData.brands,
          mobile: nav.userAgentData.mobile,
          platform: nav.userAgentData.platform,
        } : null,
        permissions: null,
        kernelErrors: kernel?.errors?.length ?? 0,
      };
    });

    // ==== CANVAS ====
    const canvasReport = await page.evaluate(async () => {
      const kernel = window.__fbStealth;
      // canvasFingerprintProbe is defined in the injected stealth script, but we can also run it directly here
      // Since we need the probe to run on the page, we'll inline it
      const scene = 'fb-stealth/canvas-probe/1';
      const width = 320;
      const height = 160;
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return { ok: false, scene: scene, width: width, height: height, reason: 'no-2d-context' };

      ctx.fillStyle = '#0b1220';
      ctx.fillRect(0, 0, width, height);
      const gradient = ctx.createLinearGradient(0, 0, width, height);
      gradient.addColorStop(0, '#e11d48');
      gradient.addColorStop(0.5, '#22d3ee');
      gradient.addColorStop(1, '#a3e635');
      ctx.fillStyle = gradient;
      ctx.fillRect(12, 12, Math.round(width * 0.44), Math.round(height * 0.38));
      ctx.globalAlpha = 0.7;
      ctx.fillStyle = '#f59e0b';
      ctx.beginPath();
      ctx.arc(Math.round(width * 0.47), Math.round(height * 0.63), Math.round(height * 0.26), 0, Math.PI * 1.6);
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.strokeStyle = '#f8fafc';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(10, height - 20);
      ctx.bezierCurveTo(width * 0.28, height * 0.25, width * 0.75, height * 0.94, width - 10, height * 0.19);
      ctx.stroke();
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 17px sans-serif';
      ctx.fillText('Cwm fjordbank 0123', 16, height - 46);
      ctx.fillStyle = '#111827';
      ctx.fillRect(Math.round(width * 0.62), Math.round(height * 0.44), Math.round(width * 0.19), Math.round(height * 0.21));

      let dataUrl = '';
      try {
        dataUrl = canvas.toDataURL('image/png');
      } catch (err) {
        return { ok: false, scene: scene, width: width, height: height, reason: 'encode-failed' };
      }
      return { ok: true, scene: scene, width: width, height: height, dataUrl: dataUrl, moduleApplied: !!(kernel && kernel.applied && kernel.applied('canvas')) };
    });

    // ==== WEBGL ====
    const webglReport = await page.evaluate(() => {
      const kernel = window.__fbStealth;
      const canvas = document.createElement('canvas');
      const gl1 = canvas.getContext('webgl');
      const gl2 = canvas.getContext('webgl2');
      const results = { webgl1: {}, webgl2: {}, debugRenderer: null, moduleApplied: !!(kernel && kernel.applied && kernel.applied('webgl')) };

      const WEBGL_PROBE_PNAMES = [
        { name: 'VENDOR', pname: 0x1f00 },
        { name: 'RENDERER', pname: 0x1f01 },
        { name: 'VERSION', pname: 0x1f02 },
        { name: 'SHADING_LANGUAGE_VERSION', pname: 0x8b8c },
        { name: 'UNMASKED_VENDOR_WEBGL', pname: 0x9245 },
        { name: 'UNMASKED_RENDERER_WEBGL', pname: 0x9246 },
        { name: 'MAX_TEXTURE_SIZE', pname: 0x0d33 },
        { name: 'MAX_VIEWPORT_DIMS', pname: 0x0d3a },
        { name: 'SUBPIXEL_BITS', pname: 0x0d50 },
        { name: 'RED_BITS', pname: 0x0d52 },
        { name: 'GREEN_BITS', pname: 0x0d53 },
        { name: 'BLUE_BITS', pname: 0x0d54 },
        { name: 'ALPHA_BITS', pname: 0x0d55 },
        { name: 'DEPTH_BITS', pname: 0x0d56 },
        { name: 'STENCIL_BITS', pname: 0x0d57 },
        { name: 'ALIASED_LINE_WIDTH_RANGE', pname: 0x846e },
        { name: 'ALIASED_POINT_SIZE_RANGE', pname: 0x846d },
        { name: 'MAX_CUBE_MAP_TEXTURE_SIZE', pname: 0x851c },
        { name: 'MAX_RENDERBUFFER_SIZE', pname: 0x84e8 },
        { name: 'MAX_VERTEX_ATTRIBS', pname: 0x8869 },
        { name: 'MAX_TEXTURE_IMAGE_UNITS', pname: 0x8872 },
        { name: 'MAX_VERTEX_TEXTURE_IMAGE_UNITS', pname: 0x8b4c },
        { name: 'MAX_COMBINED_TEXTURE_IMAGE_UNITS', pname: 0x8b4d },
        { name: 'MAX_VERTEX_UNIFORM_VECTORS', pname: 0x8dfb },
        { name: 'MAX_VARYING_VECTORS', pname: 0x8dfc },
        { name: 'MAX_FRAGMENT_UNIFORM_VECTORS', pname: 0x8dfd },
        { name: 'IMPLEMENTATION_COLOR_READ_FORMAT', pname: 0x8b9b },
        { name: 'IMPLEMENTATION_COLOR_READ_TYPE', pname: 0x8b9a },
        { name: 'MAX_TEXTURE_MAX_ANISOTROPY_EXT', pname: 0x84ff },
        { name: 'SAMPLE_BUFFERS', pname: 0x80a8 },
        { name: 'SAMPLES', pname: 0x80a9 },
        { name: 'MAX_ELEMENT_INDEX', pname: 0x8d6b },
        { name: 'MAX_DRAW_BUFFERS', pname: 0x8824 },
        { name: 'MAX_SAMPLES', pname: 0x8d57 },
        { name: 'FRAGMENT_SHADER_DERIVATIVE_HINT', pname: 0x8b8b },
      ];

      const getValues = (gl, label) => {
        if (!gl) return null;
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        const vals = {};
        for (const probe of WEBGL_PROBE_PNAMES) {
          try {
            vals[probe.name] = gl.getParameter(probe.pname);
          } catch (e) {
            vals[probe.name] = `error: ${e.message}`;
          }
        }
        if (ext) {
          vals.UNMASKED_VENDOR_WEBGL = gl.getParameter(ext.UNMASKED_VENDOR_WEBGL);
          vals.UNMASKED_RENDERER_WEBGL = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
        }
        return vals;
      };

      results.webgl1 = getValues(gl1, 'webgl1');
      results.webgl2 = getValues(gl2, 'webgl2');
      if (gl1) {
        const ext = gl1.getExtension('WEBGL_debug_renderer_info');
        if (ext) {
          results.debugRenderer = {
            vendor: gl1.getParameter(ext.UNMASKED_VENDOR_WEBGL),
            renderer: gl1.getParameter(ext.UNMASKED_RENDERER_WEBGL),
          };
        }
      }
      return results;
    });

    // ==== AUDIO ====
    const audioReport = await page.evaluate(async () => {
      const kernel = window.__fbStealth;
      const scene = 'fb-stealth/audio-probe/1';
      const report = { ok: false, scene: scene };

      function checksumBytesOf(bytes) {
        let hash = 0x811c9dc5;
        for (let index = 0; index < bytes.length; index += 1) {
          hash ^= bytes[index];
          hash = Math.imul(hash, 0x01000193) >>> 0;
        }
        return (hash >>> 0).toString(16).padStart(8, '0');
      }

      function checksumFloat(values) {
        if (!values || typeof values.length !== 'number') return '00000000';
        const bytes = new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
        return checksumBytesOf(bytes);
      }

      function meanAbs(values) {
        let total = 0;
        let count = 0;
        for (let index = 0; index < values.length; index += 1) {
          const value = values[index];
          if (!isFinite(value)) continue;
          total += value < 0 ? -value : value;
          count += 1;
        }
        return count === 0 ? 0 : total / count;
      }

      function sumOf(values) {
        let total = 0;
        for (let index = 0; index < values.length; index += 1) {
          const value = values[index];
          if (!isFinite(value)) continue;
          total += value;
        }
        return total;
      }

      function sameBytes(left, right) {
        if (!left || !right || left.length !== right.length) return false;
        for (let index = 0; index < left.length; index += 1) {
          if (left[index] !== right[index]) return false;
        }
        return true;
      }

      try {
        if (typeof OfflineAudioContext !== 'function') {
          report.reason = 'no-offline-audio-context';
          return { ...report, moduleApplied: !!(kernel && kernel.applied && kernel.applied('audio')) };
        }
        const fftSize = 2048;
        const sampleRate = 44100;
        const seconds = 0.25;
        const frequency = 10000;
        const gainValue = 0.5;
        const waveType = 'triangle';

        const audioContext = new OfflineAudioContext(1, Math.max(128, Math.floor(sampleRate * seconds)), sampleRate);
        const analyser = audioContext.createAnalyser();
        analyser.fftSize = fftSize;
        analyser.smoothingTimeConstant = 0;
        const oscillator = audioContext.createOscillator();
        oscillator.type = waveType;
        oscillator.frequency.value = frequency;
        const gain = audioContext.createGain();
        gain.gain.value = gainValue;
        oscillator.connect(gain);
        gain.connect(analyser);
        analyser.connect(audioContext.destination);
        oscillator.start(0);
        const rendered = await audioContext.startRendering();

        const frequencyData = new Float32Array(analyser.frequencyBinCount);
        analyser.getFloatFrequencyData(frequencyData);
        const frequencyAgain = new Float32Array(analyser.frequencyBinCount);
        analyser.getFloatFrequencyData(frequencyAgain);
        const byteFrequency = new Uint8Array(analyser.frequencyBinCount);
        analyser.getByteFrequencyData(byteFrequency);
        const byteFrequencyAgain = new Uint8Array(analyser.frequencyBinCount);
        analyser.getByteFrequencyData(byteFrequencyAgain);
        const timeDomain = new Float32Array(analyser.fftSize);
        analyser.getFloatTimeDomainData(timeDomain);
        const timeDomainAgain = new Float32Array(analyser.fftSize);
        analyser.getFloatTimeDomainData(timeDomainAgain);
        const byteTimeDomain = new Uint8Array(analyser.fftSize);
        analyser.getByteTimeDomainData(byteTimeDomain);
        const byteTimeDomainAgain = new Uint8Array(analyser.fftSize);
        analyser.getByteTimeDomainData(byteTimeDomainAgain);

        const channelData = rendered.getChannelData(0);
        const channelAgain = rendered.getChannelData(0);

        const moduleApplied = !!(kernel && typeof kernel.applied === 'function' && kernel.applied('audio'));

        report.ok = true;
        report.sampleRate = sampleRate;
        report.fftSize = analyser.fftSize;
        report.frequencyBins = frequencyData.length;
        report.renderedSamples = rendered.length;
        report.waveType = waveType;
        report.frequencySum = sumOf(frequencyData);
        report.frequencySignature = Math.round(meanAbs(frequencyData) * 1e6) / 1e6;
        report.frequencyChecksum = checksumFloat(frequencyData);
        report.byteFrequencySum = (function () {
          let total = 0;
          for (let index = 0; index < byteFrequency.length; index += 1) total += byteFrequency[index];
          return total;
        })();
        report.byteFrequencyChecksum = checksumBytesOf(byteFrequency);
        report.timeDomainSum = sumOf(timeDomain);
        report.timeDomainSignature = Math.round(meanAbs(timeDomain) * 1e6) / 1e6;
        report.timeDomainChecksum = checksumFloat(timeDomain);
        report.byteTimeDomainChecksum = checksumBytesOf(byteTimeDomain);
        report.channelDataLength = channelData ? channelData.length : 0;
        report.channelDataChecksum = checksumFloat(channelData);
        report.channelDataMeanAbs = channelData ? Math.round(meanAbs(channelData) * 1e6) / 1e6 : 0;
        report.stability = {
          floatFrequency: sameBytes(new Uint8Array(frequencyData.buffer, frequencyData.byteOffset, frequencyData.byteLength), new Uint8Array(frequencyAgain.buffer, frequencyAgain.byteOffset, frequencyAgain.byteLength)),
          byteFrequency: sameBytes(byteFrequency, byteFrequencyAgain),
          floatTimeDomain: sameBytes(new Uint8Array(timeDomain.buffer, timeDomain.byteOffset, timeDomain.byteLength), new Uint8Array(timeDomainAgain.buffer, timeDomainAgain.byteOffset, timeDomainAgain.byteLength)),
          byteTimeDomain: sameBytes(byteTimeDomain, byteTimeDomainAgain),
          channelData: sameBytes(
            new Uint8Array(channelData.buffer, channelData.byteOffset, channelData.byteLength),
            new Uint8Array(channelAgain.buffer, channelAgain.byteOffset, channelAgain.byteLength),
          ),
        };
        report.moduleApplied = moduleApplied;
        report.moduleErrors =
          kernel && Array.isArray(kernel.errors) ? kernel.errors.slice(0, 5).map(function (entry) {
            return String(entry && entry.label) + ': ' + String(entry && entry.message);
          }) : [];
        return report;
      } catch (error) {
        report.ok = false;
        report.reason = 'probe-failed';
        try {
          report.error = error && error.message ? String(error.message) : String(error);
        } catch (ignored) {
          report.error = 'unstringifiable error';
        }
        return { ...report, moduleApplied: !!(kernel && kernel.applied && kernel.applied('audio')) };
      }
    });

    // ==== WEBRTC ====
    const webrtcReport = await page.evaluate(() => {
      const kernel = window.__fbStealth;
      const RTC = window.RTCPeerConnection || window.webkitRTCPeerConnection;
      if (!RTC) return { available: false, moduleApplied: !!(kernel && kernel.applied && kernel.applied('webrtc')) };

      return new Promise((resolve) => {
        try {
          const pc = new RTC({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
          const candidates = [];
          pc.onicecandidate = (e) => {
            if (e.candidate) {
              candidates.push(e.candidate.candidate);
            } else {
              // end of candidates
              pc.close();
              resolve({ available: true, candidates, moduleApplied: !!(kernel && kernel.applied && kernel.applied('webrtc')) });
            }
          };
          pc.createDataChannel('test');
          pc.createOffer().then((offer) => pc.setLocalDescription(offer)).catch(() => pc.close());
          // timeout
          setTimeout(() => {
            pc.close();
            resolve({ available: true, candidates, timeout: true, moduleApplied: !!(kernel && kernel.applied && kernel.applied('webrtc')) });
          }, 5000);
        } catch (err) {
          resolve({ available: false, error: err.message, moduleApplied: !!(kernel && kernel.applied && kernel.applied('webrtc')) });
        }
      });
    });

    stealthReport = {
      ok: true,
      profile: profileName,
      seed: stealthContext.seed,
      gpuProfile: stealthContext.gpuProfile,
      modules: { loaded: modules, missing: missingModules },
      scriptHash,
      base: baseReport,
      canvas: canvasReport,
      webgl: webglReport,
      audio: audioReport,
      webrtc: webrtcReport,
      timestamp: new Date().toISOString(),
    };
  } catch (err) {
    logger.error('stealth probe failed', { error: err });
    stealthReport = {
      ok: false,
      error: err.message,
      profile: profileName,
      modules: { loaded: modules, missing: missingModules },
      scriptHash,
      timestamp: new Date().toISOString(),
    };
  } finally {
    await page.close().catch(() => {});
    await close();
  }

  // ---- Evaluate pass/fail ----
  let exitCode = 0;
  const failures = [];

  // base checks
  if (stealthReport.base) {
    if (stealthReport.base.webdriver !== false) {
      failures.push('webdriver not false');
      exitCode = 1;
    }
    if (stealthReport.base.userAgent && /headless/i.test(stealthReport.base.userAgent)) {
      failures.push('userAgent contains "Headless"');
      exitCode = 1;
    }
    if (stealthReport.base.plugins && stealthReport.base.plugins.length === 0) {
      failures.push('plugins array is empty');
      exitCode = 1;
    }
    if (!stealthReport.base.chrome?.runtime) {
      failures.push('chrome.runtime missing');
      exitCode = 1;
    }
    if (stealthReport.base.kernelErrors > 0) {
      failures.push(`${stealthReport.base.kernelErrors} kernel errors`);
      exitCode = 1;
    }
  }

  // canvas checks
  if (stealthReport.canvas) {
    if (!stealthReport.canvas.ok) {
      failures.push(`canvas probe failed: ${stealthReport.canvas.reason}`);
      exitCode = 1;
    } else {
      if (!stealthReport.canvas.dataUrl) {
        failures.push('canvas no dataUrl');
        exitCode = 1;
      }
      if (!stealthReport.canvas.moduleApplied) {
        failures.push('canvas module not applied');
        exitCode = 1;
      }
    }
  }

  // webgl checks
  if (stealthReport.webgl) {
    const checkGl = (gl, label) => {
      if (!gl) return;
      for (const [key, value] of Object.entries(gl)) {
        if (value && typeof value === 'string' && WEBGL_FORBIDDEN_PATTERN.test(value)) {
          failures.push(`${label}: ${key} leaks forbidden pattern: ${value}`);
          exitCode = 1;
        }
      }
    };
    checkGl(stealthReport.webgl.webgl1, 'webgl1');
    checkGl(stealthReport.webgl.webgl2, 'webgl2');
    if (stealthReport.webgl.debugRenderer) {
      const { vendor, renderer } = stealthReport.webgl.debugRenderer;
      if (vendor && WEBGL_FORBIDDEN_PATTERN.test(vendor)) {
        failures.push(`debugRenderer.vendor leaks: ${vendor}`);
        exitCode = 1;
      }
      if (renderer && WEBGL_FORBIDDEN_PATTERN.test(renderer)) {
        failures.push(`debugRenderer.renderer leaks: ${renderer}`);
        exitCode = 1;
      }
    }
    if (!stealthReport.webgl.moduleApplied) {
      failures.push('webgl module not applied');
      exitCode = 1;
    }
  }

  // audio checks
  if (stealthReport.audio) {
    if (!stealthReport.audio.ok) {
      failures.push(`audio probe failed: ${stealthReport.audio.reason}`);
      exitCode = 1;
    }
    if (!stealthReport.audio.moduleApplied) {
      failures.push('audio module not applied');
      exitCode = 1;
    }
    // stability check
    if (stealthReport.audio.stability) {
      for (const [key, stable] of Object.entries(stealthReport.audio.stability)) {
        if (stable === false) {
          failures.push(`audio ${key} not stable across reads`);
          exitCode = 1;
        }
      }
    }
  }

  // webrtc checks
  if (stealthReport.webrtc) {
    if (!stealthReport.webrtc.available) {
      failures.push('webrtc not available');
      exitCode = 1;
    }
    if (stealthReport.webrtc.candidates) {
      const blockedPatterns = [/10\./, /172\.(1[6-9]|2\d|3[01])\./, /192\.168\./, /169\.254\./, /127\./, /\.local/, /fc00:/, /fe80:/];
      for (const candidate of stealthReport.webrtc.candidates) {
        for (const pattern of blockedPatterns) {
          if (pattern.test(candidate)) {
            failures.push(`webrtc leaked private/mDNS address in candidate: ${candidate}`);
            exitCode = 1;
            break;
          }
        }
      }
    }
    if (!stealthReport.webrtc.moduleApplied) {
      failures.push('webrtc module not applied');
      exitCode = 1;
    }
  }

  if (missingModules.length > 0) {
    failures.push(`missing modules: ${missingModules.join(', ')}`);
    exitCode = 1;
  }

  if (failures.length > 0) {
    stealthReport.failures = failures;
    stealthReport.ok = false;
  }

  if (json) {
    process.stdout.write(JSON.stringify(stealthReport, null, 2) + '\n');
  } else {
    logger.info('stealth check complete', { ok: stealthReport.ok, failures: failures.length, profile: profileName });
    if (failures.length > 0) {
      logger.error('stealth check failed', { failures });
    }
  }

  return exitCode;
}

export const summary = 'Print a JSON fingerprint report from a headless browser; exit non-zero if a probe fails';

export async function help() {
  return `
stealth:check [--profile <name>]

Runs the full anti-detection suite in a headless Chromium and prints a JSON fingerprint report.
Exit code 0 = all probes passed; 1 = any probe failed (missing modules, leaks, instability).

Output fields:
  - base: navigator, plugins, chrome, userAgentData, permissions, kernel errors
  - canvas: dataUrl, scene, stability, moduleApplied
  - webgl: webgl1/webgl2 getParameter map, debugRenderer, forbidden-pattern scan
  - audio: frequency/time-domain checksums, stability, moduleApplied
  - webrtc: gathered ICE candidates, leak scan, moduleApplied

The report includes the script hash, loaded/missing modules and the per-session seed/gpuProfile.
  `.trim();
}
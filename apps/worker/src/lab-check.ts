import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import pngjs from 'pngjs';
import { labPage } from '../../../packages/artifacts/src/lab-page';
import { ArtifactControlUnavailableError } from './artifact-process';

const { PNG } = pngjs;
const MAX_SOURCE_BYTES = 1_000_000;
/** The whole check, browser start and screenshot included. */
const BUDGET_MS = 10_000;
/** Never resolved: every request to it is answered by the route below or blocked. */
const ORIGIN = 'https://mentat-lab.invalid';
const HARNESS_URL = `${ORIGIN}/`;
const SHELL_URL = `${ORIGIN}/mentat-lab`;
const WIDTH = 640;
const NARROW_WIDTH = 300;
const INITIAL_HEIGHT = 360;
const MAX_HEIGHT = 1600;
/** A pixel counts as drawn when a channel differs from the background by at least this much; a preview needs this many. */
const VISIBLE_DELTA = 24;
const MIN_VISIBLE_PIXELS = 64;
const HARNESS = '<!doctype html><html lang="it"><head><meta charset="utf-8"><title>Mentat</title></head><body style="margin:0;background:#fff"></body></html>';
const HARNESS_POLICY = `default-src 'none'; frame-src ${SHELL_URL}; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`;
/**
 * Runs in the harness page, the opaque frame's parent: the same frame and protocol as the real parent. It resolves on the first
 * `ready` or on the first fault; later faults stay in `globalThis.mentatLab.fault`. A plain string, so no transpiler helper ends up in it.
 */
const PARENT = `(args) => new Promise((resolve) => {
  const state = { fault: null, ready: false };
  globalThis.mentatLab = state;
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.style.cssText = 'display:block;color-scheme:light dark;background:Canvas;border:0;width:' + args.width + 'px;height:' + args.height + 'px';
  const plain = (value, keys) => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
  const fail = (reason) => { if (state.fault === null) state.fault = reason; resolve(); };
  window.addEventListener('message', (event) => {
    if (event.source !== frame.contentWindow || event.origin !== 'null') return fail('lab_message_foreign');
    const message = event.data;
    if (!plain(message, ['type', 'value'])) return fail('lab_message_malformed');
    const { type, value } = message;
    if (type === 'ready' && value === true && !state.ready) { state.ready = true; resolve(); return; }
    if (type === 'failure' && typeof value === 'string') return fail('lab_failure: ' + value.slice(0, 200));
    if (type === 'height' && typeof value === 'number' && Number.isFinite(value) && value > 0) {
      frame.style.height = Math.min(Math.ceil(value), args.maxHeight) + 'px';
      return;
    }
    if (type === 'interaction' && plain(value, ['name', 'value']) && typeof value.name === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/.test(value.name)
      && (typeof value.value === 'boolean' || (typeof value.value === 'number' && Number.isFinite(value.value)) || (typeof value.value === 'string' && value.value.length <= 160))) return;
    fail('lab_message_malformed');
  });
  let loaded = false;
  frame.addEventListener('load', () => {
    if (loaded) return fail('lab_reloaded');
    loaded = true;
    frame.contentWindow.postMessage({ type: 'start', value: { source: args.source, initial: {} } }, '*');
  });
  frame.src = args.shellUrl;
  document.body.append(frame);
})`;
const TWO_FRAMES = 'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))';

function launch(timeout: number) {
  return chromium.launch({
    headless: true, timeout, env: browserEnvironment(),
    args: [
      '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking', '--disable-component-update',
      '--disable-extensions', '--disable-sync', '--disable-default-apps', '--no-first-run', '--disable-breakpad', '--renderer-process-limit=2',
      '--js-flags=--max-old-space-size=128',
    ],
  });
}

let probe: Promise<void> | undefined;
/** Do not spend a generation on a worker that cannot load its interpreter or launch Chromium. */
export function requireLabChecker(): Promise<void> {
  return probe ??= (async () => {
    await labPage();
    const browser = await launch(BUDGET_MS);
    await browser.close();
  })().catch((error) => {
    probe = undefined;
    throw error;
  });
}

/**
 * Mounts a level 3 HTML program in the trusted lab shell, inside a fresh headless Chromium that reaches no network, and returns a
 * screenshot of its first paint as preview. The generated program is only ever handed to the shell as a string by postMessage.
 */
export async function checkLab(source: string): Promise<{ svg: string; states: number; parseMs: number; renderMs: number; controls: unknown }> {
  const started = performance.now();
  const bytes = Buffer.byteLength(source, 'utf8');
  if (bytes === 0 || bytes > MAX_SOURCE_BYTES) throw new Error('lab_source_size');
  let shell: { html: string; policy: string };
  try { shell = await labPage(); } catch (error) { throw new ArtifactControlUnavailableError(`lab_shell_unavailable: ${short(error)}`); }

  const remaining = () => Math.max(1, BUDGET_MS - (performance.now() - started));
  let browser: Browser | undefined;
  let outcome: Error | null = null;
  let closing = false;
  const stop = (reason: Error) => {
    outcome ??= reason;
    closing = true;
    void browser?.close().catch(() => undefined);
  };
  const timer = setTimeout(() => stop(new Error('lab_timeout')), remaining());
  try {
    try {
      browser = await launch(remaining());
    } catch (error) {
      if (outcome) throw outcome;
      throw new ArtifactControlUnavailableError(`lab_browser_unavailable: ${short(error)}`);
    }
    if (outcome) throw outcome;
    browser.on('disconnected', () => { if (!closing) stop(new ArtifactControlUnavailableError('lab_browser_disconnected')); });

    let context: BrowserContext;
    let page: Page;
    try {
      context = await browser.newContext({
        colorScheme: 'light', acceptDownloads: false, serviceWorkers: 'block', viewport: { width: WIDTH, height: MAX_HEIGHT }, deviceScaleFactor: 1,
        locale: 'it-IT', timezoneId: 'UTC', permissions: [],
      });
      page = await context.newPage();
    } catch (error) {
      throw outcome ?? new ArtifactControlUnavailableError(`lab_browser_unavailable: ${short(error)}`);
    }
    const served = { harness: false, shell: false };
    await context.route('**/*', async (route) => {
      const request = route.request();
      const url = request.url();
      const navigation = request.method() === 'GET' && request.isNavigationRequest();
      if (navigation && url === HARNESS_URL && !served.harness) {
        served.harness = true;
        await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS, headers: { 'content-security-policy': HARNESS_POLICY, 'cache-control': 'no-store' } }).catch(() => undefined);
      } else if (navigation && url === SHELL_URL && served.harness && !served.shell) {
        served.shell = true;
        await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: shell.html, headers: { 'content-security-policy': shell.policy, 'cache-control': 'no-store' } }).catch(() => undefined);
      } else {
        // Chromium asks for the top page's icon by itself: blocked without blaming the program.
        if (url !== `${ORIGIN}/favicon.ico`) stop(new Error('lab_request_blocked'));
        await route.abort('blockedbyclient').catch(() => undefined);
      }
    });
    page.on('pageerror', () => stop(new Error('lab_script_error')));
    page.on('crash', () => stop(new Error('lab_crashed')));
    page.on('popup', () => stop(new Error('lab_popup')));
    page.on('download', () => stop(new Error('lab_download')));

    try { await page.goto(HARNESS_URL, { waitUntil: 'domcontentloaded', timeout: remaining() }); } catch (error) {
      throw outcome ?? new ArtifactControlUnavailableError(`lab_harness_unavailable: ${short(error)}`);
    }
    const mountStarted = performance.now();
    await page.evaluate(`globalThis.mentatMount = ${PARENT}; undefined`);
    await page.evaluate((args) => (globalThis as unknown as { mentatMount: (input: typeof args) => Promise<void> }).mentatMount(args),
      { source, shellUrl: SHELL_URL, width: WIDTH, height: INITIAL_HEIGHT, maxHeight: MAX_HEIGHT });
    await failOnFault(page);
    const parseMs = performance.now() - mountStarted;

    const frameElement = await page.$('iframe');
    const lab = await frameElement?.contentFrame();
    if (!frameElement || !lab) throw new Error('lab_frame_missing');
    // Keep the first view for Appunti. CSS can hide everything at a different width or in dark mode.
    const capture = async (width: number, theme: 'light' | 'dark') => {
      await frameElement.evaluate((frame, size) => { frame.style.width = `${size}px`; }, width);
      // Let the frame paint and the parent apply any resulting height change.
      await lab.evaluate(TWO_FRAMES);
      await page.evaluate(TWO_FRAMES);
      await failOnFault(page);
      const screenshot = await frameElement.screenshot({ type: 'png', animations: 'allow', caret: 'hide', scale: 'css', timeout: remaining() });
      await failOnFault(page);
      return visibleImage(screenshot, width, theme);
    };
    const initial = await capture(WIDTH, 'light');
    await capture(NARROW_WIDTH, 'light');
    await page.emulateMedia({ colorScheme: 'dark' });
    await capture(NARROW_WIDTH, 'dark');
    await capture(WIDTH, 'dark');
    const renderMs = performance.now() - mountStarted - parseMs;
    if (outcome) throw outcome;
    const svg = preview(initial);
    if (performance.now() - started > BUDGET_MS) throw new Error('lab_timeout');
    return { svg, states: 1, parseMs: Math.round(parseMs), renderMs: Math.round(renderMs), controls: null };
  } catch (error) {
    if (outcome) throw outcome;
    if (error instanceof ArtifactControlUnavailableError || (error instanceof Error && error.message.startsWith('lab_'))) throw error;
    throw new Error(`lab_check_failed: ${short(error)}`);
  } finally {
    clearTimeout(timer);
    closing = true;
    await browser?.close().catch(() => undefined);
  }
}

async function failOnFault(page: Page): Promise<void> {
  const fault: unknown = await page.evaluate('globalThis.mentatLab ? globalThis.mentatLab.fault : "lab_parent_missing"');
  if (fault !== null) throw new Error(typeof fault === 'string' ? fault.slice(0, 240) : 'lab_message_malformed');
}

function visibleImage(screenshot: Buffer, width: number, theme: string): pngjs.PNG {
  const image = PNG.sync.read(screenshot);
  const { data } = image;
  // Chromium captures onto an opaque background. A nearly blank frame has a majority colour; no per-pixel map needed.
  let candidate = 0;
  let votes = 0;
  for (let i = 0; i < data.length; i += 4) {
    const rgb = data.readUInt32BE(i);
    if (!votes) candidate = rgb;
    votes += rgb === candidate ? 1 : -1;
  }
  const red = candidate >>> 24;
  const green = (candidate >>> 16) & 255;
  const blue = (candidate >>> 8) & 255;
  let visible = 0;
  for (let i = 0; i < data.length && visible < MIN_VISIBLE_PIXELS; i += 4) {
    if (Math.abs(data[i]! - red) >= VISIBLE_DELTA || Math.abs(data[i + 1]! - green) >= VISIBLE_DELTA
      || Math.abs(data[i + 2]! - blue) >= VISIBLE_DELTA) visible += 1;
  }
  if (visible < MIN_VISIBLE_PIXELS) throw new Error(`lab_preview_empty: ${width}px ${theme}`);
  return image;
}

/** Re-encode only the preview we keep: it contains nothing but pixels the worker decoded. */
function preview(image: pngjs.PNG): string {
  const { width, height } = image;
  // Bound the stored preview even for a full-height noisy canvas. Leave ordinary diagrams at their original resolution.
  let pixels: pngjs.PNG = image;
  let encoded = PNG.sync.write(pixels, { colorType: 6 }).toString('base64');
  while (encoded.length > 512_000) {
    const smaller = new PNG({ width: Math.ceil(pixels.width / 2), height: Math.ceil(pixels.height / 2) });
    for (let y = 0; y < smaller.height; y++) {
      for (let x = 0; x < smaller.width; x++) {
        smaller.data.writeUInt32BE(pixels.data.readUInt32BE((y * pixels.width + x) * 8), (y * smaller.width + x) * 4);
      }
    }
    pixels = smaller;
    encoded = PNG.sync.write(pixels, { colorType: 6 }).toString('base64');
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img"><image width="${width}" height="${height}" href="data:image/png;base64,${encoded}"/></svg>`;
}

/** Only what Chromium needs to start: no proxy, credential or secret of the worker reaches the browser. */
function browserEnvironment(): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const name of ['PATH', 'HOME', 'TMPDIR', 'LANG', 'FONTCONFIG_PATH', 'FONTCONFIG_FILE']) {
    const value = process.env[name];
    if (value !== undefined) environment[name] = value;
  }
  return environment;
}

function short(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split('\n')[0]!.slice(0, 200);
}

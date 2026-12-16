// The `test` of every e2e spec. With MENTAT_LAYOUT_AUDIT=<directory> each browser context of the run (the default one
// and those a spec opens with `browser.newContext()`, also in hooks) gets the in-page layout checker; each new finding
// is appended to <directory>/<viewport>/findings.jsonl with a screenshot in <directory>/<viewport>/shots/. Unset, this
// is Playwright's own `test`. See docs/development.md, «Audit del layout».
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test as base, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { installLayoutAuditChecker, type LayoutAuditFinding } from './layout-audit-checker';
import { auditContextOptions, auditViewport, outputRoot } from './layout-audit-options';

const BINDING = '__mentatLayoutAuditReport';
const SCREENSHOT_MARGIN = 24;
const SCREENSHOT_MIN = { width: 320, height: 160 };

const outputDirectory = outputRoot ? join(outputRoot, auditViewport?.label ?? 'default') : null;
if (outputDirectory) mkdirSync(join(outputDirectory, 'shots'), { recursive: true });

interface Owner { file: string; title: string }

function currentOwner(fallback: Owner): Owner {
  try {
    const info = base.info();
    return { file: relative(process.cwd(), info.file), title: info.titlePath.slice(1).join(' › ') };
  } catch {
    return fallback;
  }
}

/** Installs the checker on `context` once; waits for the checks and screenshots in flight before the context closes. */
async function auditContext(context: BrowserContext, directory: string): Promise<void> {
  const creator = currentOwner({ file: 'unknown', title: 'hook' });
  const seen = new WeakMap<Page, Set<string>>();
  const inFlight = new Set<Promise<void>>();
  await context.exposeBinding(BINDING, ({ page }, finding: LayoutAuditFinding) => {
    const keys = seen.get(page) ?? new Set<string>();
    seen.set(page, keys);
    if (keys.has(finding.key)) return;
    keys.add(finding.key);
    const task = record(page, finding, currentOwner(creator), directory).finally(() => inFlight.delete(task));
    inFlight.add(task);
    return task;
  });
  await context.addInitScript(installLayoutAuditChecker, BINDING);
  const close = context.close.bind(context);
  context.close = async (options) => {
    const owner = currentOwner(creator);
    await Promise.all(context.pages().map(async (page) => {
      const stats = await Promise.race([page.evaluate(() => window.__mentatLayoutAudit?.flush()).catch(() => undefined), delay(5_000)]);
      if (stats) appendFileSync(join(directory, 'stats.jsonl'), `${JSON.stringify({ spec: owner.file, test: owner.title, urlPath: new URL(page.url()).pathname, ...stats })}\n`);
    }));
    await Promise.all(inFlight);
    return close(options);
  };
}

async function record(page: Page, finding: LayoutAuditFinding, owner: Owner, directory: string): Promise<void> {
  const name = `${finding.rule}-${basename(owner.file, '.spec.ts')}-${randomUUID().slice(0, 8)}.png`;
  let screenshot: string | null = join('shots', name);
  try {
    // The element plus a margin, at least SCREENSHOT_MIN wide and tall so a tiny element is shown with its surroundings.
    const boxLeft = Math.min(...finding.highlights.map((rect) => rect.x));
    const boxTop = Math.min(...finding.highlights.map((rect) => rect.y));
    const boxRight = Math.max(...finding.highlights.map((rect) => rect.x + rect.width));
    const boxBottom = Math.max(...finding.highlights.map((rect) => rect.y + rect.height));
    const padX = Math.max(SCREENSHOT_MARGIN, (SCREENSHOT_MIN.width - (boxRight - boxLeft)) / 2);
    const padY = Math.max(SCREENSHOT_MARGIN, (SCREENSHOT_MIN.height - (boxBottom - boxTop)) / 2);
    const [left, top, right, bottom] = [boxLeft - padX, boxTop - padY, boxRight + padX, boxBottom + padY];
    const { width, height } = finding.viewport;
    const inView = right > 0 && bottom > 0 && left < width && top < height;
    // Out of the viewport: a full-page shot in document coordinates (right for pages that scroll the document).
    const clip = inView
      ? { x: Math.max(0, left), y: Math.max(0, top), width: Math.min(width, right) - Math.max(0, left), height: Math.min(height, bottom) - Math.max(0, top) }
      : { x: Math.max(0, left + finding.scroll.x), y: Math.max(0, top + finding.scroll.y), width: right - left, height: bottom - top };
    await page.screenshot({ path: join(directory, screenshot), clip, fullPage: !inView, timeout: 5_000 });
  } catch {
    screenshot = null;
  }
  // The page keeps running while the shot is taken: a shot of an element that moved or left in the meantime is marked stale.
  const screenshotStale = screenshot ? !(await page.evaluate((key) => window.__mentatLayoutAudit?.current(key) ?? false, finding.key).catch(() => false)) : undefined;
  appendFileSync(join(directory, 'findings.jsonl'), `${JSON.stringify({ ...finding, spec: owner.file, test: owner.title, screenshot, screenshotStale })}\n`);
}

/** Every context the browser opens while auditing, with the pass viewport when the spec does not choose one. */
function auditBrowser(browser: Browser, directory: string): () => void {
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (options = {}) => {
    const context = await newContext(options.viewport === undefined && auditContextOptions ? { ...auditContextOptions, ...options } : options);
    await auditContext(context, directory);
    return context;
  };
  return () => { browser.newContext = newContext; };
}

export const test = base.extend({
  browser: [async ({ browser }, use) => {
    const restore = outputDirectory ? auditBrowser(browser, outputDirectory) : null;
    await use(browser);
    restore?.();
  }, { scope: 'worker' }],
});

export { expect };

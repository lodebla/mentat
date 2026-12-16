// Environment of the opt-in layout audit, shared by playwright.config.ts and audited-test.ts.

export interface LayoutAuditViewport {
  label: string;
  options: { viewport: { width: number; height: number }; isMobile: boolean; hasTouch: boolean };
}

/** MENTAT_LAYOUT_AUDIT: the output directory; unset, the audit is off. */
export const outputRoot = process.env.MENTAT_LAYOUT_AUDIT || null;

/** MENTAT_LAYOUT_AUDIT_VIEWPORT=<width>x<height>; narrower than 768 px it is a phone (`isMobile`, `hasTouch`). */
export const auditViewport: LayoutAuditViewport | null = (() => {
  const value = process.env.MENTAT_LAYOUT_AUDIT_VIEWPORT;
  if (!outputRoot || !value) return null;
  const match = /^(\d+)x(\d+)$/.exec(value);
  if (!match) throw new Error(`MENTAT_LAYOUT_AUDIT_VIEWPORT must be <width>x<height>, not ${value}`);
  const width = Number(match[1]);
  const height = Number(match[2]);
  const phone = width < 768;
  return { label: value, options: { viewport: { width, height }, isMobile: phone, hasTouch: phone } };
})();

/** MENTAT_LAYOUT_AUDIT_BROWSER=chromium|firefox|webkit: the browser of the pass (Chromium when unset). */
export const auditBrowserName = ((): 'chromium' | 'firefox' | 'webkit' | null => {
  const value = process.env.MENTAT_LAYOUT_AUDIT_BROWSER;
  if (!outputRoot || !value) return null;
  if (value !== 'chromium' && value !== 'firefox' && value !== 'webkit') throw new Error(`MENTAT_LAYOUT_AUDIT_BROWSER must be chromium, firefox or webkit, not ${value}`);
  return value;
})();

/** Viewport of the pass for every context the spec does not size itself (Firefox has no `isMobile`). */
export const auditContextOptions = auditViewport
  ? (auditBrowserName === 'firefox' ? { viewport: auditViewport.options.viewport, hasTouch: auditViewport.options.hasTouch } : auditViewport.options)
  : null;

/** Options of an audit pass, for the `use` of playwright.config.ts: nothing when the audit is off. */
export const layoutAuditUse = { ...auditContextOptions, ...(auditBrowserName ? { browserName: auditBrowserName } : {}) };

'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';

/**
 * A named box that scrolls on its own. It joins the tab order only while its content is wider than the box, so a keyboard user can
 * scroll it with the arrows without an extra stop when nothing is hidden.
 */
export function ScrollRegion({ label, testId, children }: { label: string; testId: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);
  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const measure = () => setOverflows(element.scrollWidth > element.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return <div ref={box} role="region" aria-label={label} data-testid={testId} tabIndex={overflows ? 0 : undefined} style={{ maxWidth: '100%', overflowX: 'auto' }}>
    {children}
  </div>;
}

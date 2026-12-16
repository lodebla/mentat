import { useLayoutEffect, useRef } from 'react';

/** Older browsers need to measure wrapped lines themselves when the draft or available width changes. */
export function useComposer(text: string) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const field = ref.current;
    if (!field || CSS.supports('field-sizing', 'content')) return;
    let width = field.clientWidth;
    function resize(area: HTMLTextAreaElement) {
      area.style.height = 'auto';
      area.style.height = `${area.scrollHeight}px`;
    }
    resize(field);
    const observer = new ResizeObserver(() => {
      if (field.clientWidth === width) return;
      width = field.clientWidth;
      resize(field);
    });
    observer.observe(field);
    return () => observer.disconnect();
  }, [text]);
  return ref;
}

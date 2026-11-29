import { describe, expect, it, vi } from 'vitest';
import { createRepositorySilenceTimer } from './repository-silence';

describe('Git transfer silence timer', () => {
  it('expires after 60 seconds without data and cancels on close', () => {
    vi.useFakeTimers();
    try {
      const expired = vi.fn();
      const timer = createRepositorySilenceTimer(expired);
      timer.reset();
      vi.advanceTimersByTime(59_999);
      expect(expired).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(expired).toHaveBeenCalledOnce();
      timer.reset();
      timer.clear();
      vi.advanceTimersByTime(60_000);
      expect(expired).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('allows an active transfer to continue beyond 60 seconds', () => {
    vi.useFakeTimers();
    try {
      const expired = vi.fn();
      const timer = createRepositorySilenceTimer(expired);
      timer.reset();
      for (let i = 0; i < 3; i += 1) {
        vi.advanceTimersByTime(30_000);
        timer.reset();
      }
      expect(expired).not.toHaveBeenCalled();
      vi.advanceTimersByTime(60_000);
      expect(expired).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});

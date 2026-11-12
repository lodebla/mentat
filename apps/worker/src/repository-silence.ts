export interface RepositoryTimer {
  setTimeout(callback: () => void, delay: number): NodeJS.Timeout;
  clearTimeout(handle: NodeJS.Timeout | undefined): void;
}

const systemTimer: RepositoryTimer = {
  setTimeout: (callback, delay) => setTimeout(callback, delay),
  clearTimeout: (handle) => clearTimeout(handle),
};

export function createRepositorySilenceTimer(
  expired: () => void,
  delay = 60_000,
  timer: RepositoryTimer = systemTimer,
): { reset(): void; clear(): void } {
  let handle: NodeJS.Timeout | undefined;
  return {
    reset() {
      timer.clearTimeout(handle);
      handle = timer.setTimeout(expired, delay);
    },
    clear() {
      timer.clearTimeout(handle);
      handle = undefined;
    },
  };
}

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = Object.freeze({
  now: () => new Date(),
});

export function fixedClock(instant: Date): Clock {
  const fixedInstant = new Date(instant.getTime());
  return Object.freeze({ now: () => new Date(fixedInstant.getTime()) });
}

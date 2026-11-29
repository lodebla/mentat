import { fixedClock, systemClock, type Clock } from '../../engine/src/clock';

/**
 * The instance clock of this process (web, worker or CLI): the fixed instant of test mode, otherwise the system clock.
 * It only reads the environment, so any module can ask for the time without starting a runtime.
 */
export function instanceClock(): Clock {
  return process.env.MENTAT_TEST_MODE === '1' && process.env.MENTAT_TEST_NOW
    ? fixedClock(new Date(process.env.MENTAT_TEST_NOW))
    : systemClock;
}

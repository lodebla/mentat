/**
 * FINAL (review I23): what an instance declares itself, from `MENTAT_INSTANCE_KIND` (`production` when absent). A test instance says so
 * on `/ready` in this header; the nightly run of the simulated learners refuses an instance that does not.
 */
export const INSTANCE_KIND_HEADER = 'x-mentat-instance-kind';

export type InstanceKind = 'production' | 'test';

export function instanceKind(environment: Readonly<Record<string, string | undefined>> = process.env): InstanceKind {
  const kind = environment.MENTAT_INSTANCE_KIND?.trim() || 'production';
  if (kind !== 'production' && kind !== 'test') throw new Error('MENTAT_INSTANCE_KIND must be production or test.');
  return kind;
}

/**
 * The facts after which the dashboard reloads the project snapshot instead of folding the event: pretest and test-out facts carry no
 * exercise, and the way another tab follows an offer, a choice or a conclusion is the snapshot.
 */
export function refreshesSnapshot(type: string): boolean {
  return type.startsWith('exercise_') || type.startsWith('pretest_') || type.startsWith('test_out_');
}

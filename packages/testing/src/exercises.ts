import { setTimeout as delay } from 'node:timers/promises';

/** The two calls of the SDK client the helper needs, so that the harness does not depend on the SDK. */
interface ExerciseClient<Request> {
  administerExercise(projectId: string, request: Request): Promise<{ readonly refs: { readonly exerciseId?: string } }>;
  getProject(projectId: string): Promise<{ readonly exercises?: readonly { readonly exerciseId: string }[] }>;
}

/**
 * Administers an exercise and returns its id. With a ready item the receipt names the exercise; without one (the pool is still being
 * filled, or a replacement is being prepared) the receipt only accepts a preparation and the worker administers the item when it is
 * ready: the exercise is then the one the project did not have before the command.
 */
export async function administeredExerciseId<Request>(client: ExerciseClient<Request>, projectId: string, request: Request, timeoutMs = 120_000): Promise<string> {
  const known = new Set(((await client.getProject(projectId)).exercises ?? []).map(({ exerciseId }) => exerciseId));
  const receipt = await client.administerExercise(projectId, request);
  if (receipt.refs.exerciseId) return receipt.refs.exerciseId;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const created = ((await client.getProject(projectId)).exercises ?? []).find(({ exerciseId }) => !known.has(exerciseId));
    if (created) return created.exerciseId;
    await delay(100);
  }
  throw new Error(`The preparation was accepted, but no exercise was administered within ${timeoutMs} ms.`);
}

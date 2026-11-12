import { fork } from 'node:child_process';
import { checkDiagramSource } from '../../../packages/artifacts/src/diagram-source';

/** A fresh, resource-limited process per check also ensures a crash cannot poison the next check. */
export function renderDiagramInChild(source: string): Promise<string> {
  const checked = checkDiagramSource(source);
  if (!checked.ok) return Promise.reject(new Error(checked.issues.map((issue) => issue.message).join(' ')));
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const child = fork(new URL('./artifact-child.mjs', import.meta.url), [], {
    execArgv: ['--max-old-space-size=256', '--disallow-code-generation-from-strings'],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  let settled = false;
  const finish = (error: Error | null, svg?: string) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    child.kill('SIGKILL');
    if (error) reject(error);
    else resolve(svg!);
  };
  const timer = setTimeout(() => finish(new Error('Artifact rendering exceeded 15 seconds.')), 15_000);
  child.once('error', (error) => finish(error));
  child.once('exit', () => finish(new Error('Artifact rendering process exited.')));
  child.once('message', (message: unknown) => {
    if (message && typeof message === 'object' && 'svg' in message && typeof message.svg === 'string') {
      finish(null, message.svg);
    } else {
      finish(new Error(message && typeof message === 'object' && 'error' in message && typeof message.error === 'string' ? message.error : 'Artifact rendering failed.'));
    }
  });
  child.send(source, (error) => { if (error) finish(error); });
  return promise;
}

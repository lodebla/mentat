import { runCode } from './code-runtime';
import type { CodeRun } from '../../contract/src/coding';

// One disposable worker per command. Only the trusted interpreter runs in the host realm.
self.onmessage = async (event: MessageEvent<CodeRun>) => {
  self.postMessage(await runCode(event.data));
};

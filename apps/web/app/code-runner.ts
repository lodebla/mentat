import type { CodeOutput, CodeRun } from '@mentat/contract';
import { labOrigin } from './lab-origin';

/** The reply port is private to this command. Closing the exercise destroys its frame and worker. */
export function runInBrowser(input: CodeRun, signal: AbortSignal): Promise<CodeOutput> {
  const origin = labOrigin();
  if (!origin) throw new Error('Il gestore non ha configurato il server di esecuzione');
  signal.throwIfAborted();
  return new Promise((resolve) => {
    const frame = document.createElement('iframe');
    const { port1, port2 } = new MessageChannel();
    const finish = (output: CodeOutput) => {
      clearTimeout(timeout);
      signal.removeEventListener('abort', stop);
      port1.close(); port2.close();
      frame.remove();
      resolve(output);
    };
    const stop = () => finish({ log: '', error: 'Esecuzione interrotta.', results: [] });
    const timeout = setTimeout(() => finish({ log: '', error: 'Il server di esecuzione non risponde. Riprova.', results: [] }), 12_000);
    signal.addEventListener('abort', stop);
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.referrerPolicy = 'no-referrer';
    frame.hidden = true;
    frame.title = 'Interprete JavaScript';
    port1.onmessage = ({ data }) => {
      if (data?.type === 'output' && Object.keys(data).length === 2) finish(data.value);
      else stop();
    };
    // The destination is opaque under sandbox. Only this frame receives the private MessagePort.
    frame.addEventListener('load', () => frame.contentWindow?.postMessage({ type: 'run', value: input }, '*', [port2]), { once: true });
    frame.src = `${origin}/mentat-code`;
    document.body.append(frame);
  });
}

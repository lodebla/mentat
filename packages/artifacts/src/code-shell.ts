import type { CodeOutput } from '../../contract/src/coding';

// esbuild injects this *trusted* program at build time. Never interpolate a file, command or test into a blob.
declare const __CODE_WORKER__: string;
let active = false;
window.addEventListener('message', (event) => {
  if (active || window.parent === window || event.source !== window.parent || event.origin === 'null' || event.ports.length !== 1
    || event.data?.type !== 'run' || Object.keys(event.data).length !== 2) return;
  active = true;
  const port = event.ports[0]!;
  const url = URL.createObjectURL(new Blob([__CODE_WORKER__], { type: 'text/javascript' }));
  let worker: Worker | undefined;
  const done = (output: CodeOutput) => {
    clearTimeout(deadline);
    worker?.terminate();
    URL.revokeObjectURL(url);
    port.postMessage({ type: 'output', value: output });
    port.close();
  };
  const failed = () => done({ log: '', error: 'Interprete non disponibile. Riprova.', results: [] });
  const deadline = setTimeout(() => done({ log: '', error: 'Tempo esaurito. Esecuzione interrotta.', results: [] }), 4000);
  try {
    worker = new Worker(url);
    worker.onmessage = ({ data }: MessageEvent<CodeOutput>) => done(data);
    worker.onerror = failed;
    worker.postMessage(event.data.value);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'SecurityError') done({ log: '', error: 'Il browser impedisce di avviare l’interprete isolato.', results: [] });
    else failed();
  }
});

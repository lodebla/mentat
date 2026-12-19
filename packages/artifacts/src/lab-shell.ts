import { mountLab } from './lab-runtime';
import { validLabState, validName, validValue, type LabValue } from './lab-state';

const root = document.getElementById('lab')!;
const host = window.parent;
let started = false;
let ready = false;
let failed = false;
let release: (() => void) | undefined;

// The embedding application restricts frame-ancestors. Pin replies to the window and origin that supplied this single program.
window.addEventListener('message', async (event) => {
  if (started || host === window || event.source !== host || event.data?.type !== 'start') return;
  started = true;
  const replyTo = event.origin;
  if (replyTo === 'null') return;
  const send = (type: string, value: unknown) => host.postMessage({ type, value }, replyTo);
  const resize = new ResizeObserver(() => {
    if (ready && !failed) send('height', Math.min(1600, Math.ceil(root.getBoundingClientRect().height) + 1));
  });
  const close = () => { resize.disconnect(); release?.(); release = undefined; };
  const fail = (diagnostic: string) => {
    if (failed) return;
    failed = true;
    send('failure', diagnostic.slice(0, 180) || 'Errore nella simulazione');
    // Do not dispose QuickJS while an exception is unwinding through its own bridge.
    queueMicrotask(close);
  };
  const { source, initial } = event.data.value ?? {};
  if (Object.keys(event.data).length !== 2 || Object.keys(event.data.value ?? {}).length !== 2 || typeof source !== 'string'
      || !source.length || source.length > 1_000_000 || new TextEncoder().encode(source).length > 1_000_000
      || !initial || Object.getPrototypeOf(initial) !== Object.prototype || (Object.keys(initial).length && !validLabState(initial))) {
    fail('Dati della simulazione non validi');
    return;
  }
  // Only an actual DOM event may produce an interaction. Scripts and animation frames never generate study history on their own.
  let input: Event | undefined;
  for (const kind of ['input', 'change', 'click']) root.addEventListener(kind, (action) => {
    if (action.isTrusted && ready) input = action;
  }, true);
  const notify = (name: string, value: LabValue) => {
    if (!failed && input?.eventPhase && validName(name) && validValue(value)) send('interaction', { name, value });
  };
  window.addEventListener('pagehide', close, { once: true });
  window.addEventListener('error', () => fail('Errore di esecuzione'));
  window.addEventListener('unhandledrejection', () => fail('Operazione non riuscita'));
  window.addEventListener('securitypolicyviolation', () => fail('Risorsa non consentita'));
  try {
    release = await mountLab(source, root, notify, fail, initial);
    if (failed) { close(); return; }
    ready = true;
    resize.observe(root);
    send('ready', true);
  } catch (error) {
    fail(error instanceof Error ? error.message : 'Errore di avvio');
  }
});

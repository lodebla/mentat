import { afterEach, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { checkLab } from '../apps/worker/src/lab-check';
import { artifactOutput } from '../apps/worker/src/static-artifacts';
import { startLabServer } from '../apps/web/src/lab-server';
import { validLabState } from '../packages/artifacts/src/lab-state';
import { acceleration, oscillation, replacementCounter } from './fixtures/lab';

let server: Server | undefined;
afterEach(() => { server?.close(); server?.closeAllConnections(); });

describe('Simulazioni in una pagina separata', () => {
  it('non pubblica mai il runner sull’host della sessione o in HTTP in produzione', async () => {
    expect(await startLabServer({ NODE_ENV: 'production' }, false)).toBeUndefined();
    for (const origin of ['http://lab.example.org', 'https://mentat.example.org:3344', 'https://mentat.example.org.', 'https://lab.example.org/app', 'https://a@lab.example.org']) {
      await expect(startLabServer({ NODE_ENV: 'production', MENTAT_PUBLIC_URL: 'https://mentat.example.org', MENTAT_LAB_ORIGIN: origin }, false)).rejects.toThrow('distinct HTTPS');
    }
    const lab = await startLabServer({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '4010' }, true);
    server = lab!.server;
    const html = await fetch(`${lab!.origin}/mentat-lab`);
    expect(html.status).toBe(200);
    const policy = html.headers.get('content-security-policy');
    for (const directive of ["default-src 'none'", "connect-src 'none'", "form-action 'none'", 'sandbox allow-scripts', 'frame-ancestors http://127.0.0.1:4010']) expect(policy).toContain(directive);
    expect(policy).not.toContain('allow-same-origin');
    expect(html.headers.get('set-cookie')).toBeNull();
    await html.body?.cancel();
    expect((await fetch(`${lab!.origin}/mentat-lab`, { method: 'POST' })).status).toBe(404);
    expect((await fetch(`${lab!.origin}/api/projects`)).status).toBe(404);
    expect((await fetch(`${lab!.origin.replace('localhost', '127.0.0.1')}/mentat-lab`)).status).toBe(404);
  });

  it('ammette 16 controlli e respinge oggetti, caratteri di controllo, chiavi riservate o un 17° controllo', () => {
    const values = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`n${i}`, i]));
    expect(validLabState(values)).toBe(true);
    for (const bad of [{ ...values, extra: true }, { constructor: true }, { prototype: 1 }, { id: 'a\nb' }, { id: ['a'] }, { id: Infinity }, { x: 'a'.repeat(161) }, {}]) {
      expect(validLabState(bad)).toBe(false);
    }
  });

  it('misura i byte UTF-8 prima dell’avvio e pubblica solo un PNG generato dal controllo', async () => {
    const page = acceleration + ' '.repeat(1_000_000 - Buffer.byteLength(acceleration));
    await expect(checkLab(page.slice(0, -1) + 'è')).rejects.toThrow('lab_source_size');
    await expect(checkLab('')).rejects.toThrow('lab_source_size');
    for (const source of [page, oscillation]) {
      const checked = await checkLab(source);
      expect(checked.svg).toMatch(/<image [^>]+href="data:image\/png;base64,iVBOR/);
      expect(checked.svg).not.toContain('<script');
    }
  });

  it('tratta la sintesi come testo, non come un secondo canale per sorgente o immagini', () => {
    const source = '<p>Forza e massa</p>';
    for (const semanticSummary of [source, 'Il risultato: <img src="x">', 'data:image/png;base64,test', '![grafico](https://example.test/1.png)', '   ']) {
      expect(() => artifactOutput({ content: [{ type: 'toolCall', name: 'submit_artifact', arguments: { type: 'interactive', source, semanticSummary } }] }, 'interactive')).toThrow('separate text');
    }
    expect(validLabState({ value: source })).toBe(false);
  });

  it('prepara il contatore a più script prima delle sostituzioni in chat', async () => {
    // The 11,000 updates run in HTMLLAB.spec.ts, across 110 real interactions, not in the one-second startup budget.
    const checked = await checkLab(oscillation + replacementCounter);
    expect(checked.svg).toContain('data:image/png');
  });

  it.each([
    ['nascosta', '<p hidden>Non visibile</p>', /lab_preview_empty/],
    ['invisibile', '<div style="opacity:0">Trasparente</div>', /lab_preview_empty/],
    ['vuota su telefono in chiaro', '<style>@media (max-width: 400px) and (prefers-color-scheme: light) {p{display:none}}</style><p>Massa e forza</p>', /lab_preview_empty/],
    ['vuota su telefono in scuro', '<style>@media (max-width: 400px) and (prefers-color-scheme: dark) {p{display:none}}</style><p>Massa e forza</p>', /lab_preview_empty/],
    ['vuota su desktop in scuro', '<style>@media (min-width: 500px) and (prefers-color-scheme: dark) {p{display:none}}</style><p>Massa e forza</p>', /lab_preview_empty/],
    ['script non valido', '<p>Prova</p><script>1 + </script>', /lab_failure/],
    ['Promise non osservata', '<p>Prova</p><script>Promise.reject(Error("guasto"))</script>', /lab_failure/],
    ['funzione asincrona', '<p>Prova</p><script>(async () => {throw Error()})()</script>', /lab_failure/],
    ['compilazione dinamica', '<p>Prova</p><script>(()=>{}).constructor("return 1")()</script>', /lab_failure/],
    ['scelta multipla non ripristinabile', '<select multiple><option>A</option><option>B</option></select>', /lab_failure/],
    ['opzione non ripristinabile', `<select id="scala"><option value="${'x'.repeat(161)}">Lunga</option></select>`, /lab_failure/],
    ['errore dopo l’avvio', '<p>Prova</p><script>requestAnimationFrame(() => { throw Error("animazione") })</script>', /lab_failure/],
    ['blocco del programma', '<p>Prova</p><script>while (true) {}</script>', /lab_failure: .*Tempo/],
    ['limite di memoria anche sui buffer', '<p>Prova</p><script>const blocks=[];for(let i=0;i<60;i++) blocks.push(new ArrayBuffer(1024*1024))</script>', /lab_failure/],
    ['richiesta esterna', '<p>Prova</p><script>fetch("https://example.org")</script>', /lab_failure/],
    ['risorsa esterna', '<p>Prova</p><img src="https://example.org/1.png">', /lab_failure|lab_request_blocked/],
    ['navigazione', '<p>Prova</p><script>location.href="https://example.org"</script>', /lab_failure/],
    ['accesso ai cookie', '<p>Prova</p><script>document.cookie="x=Test"</script>', /lab_failure/],
    ['SVG con eventi', '<svg><rect onload="alert(1)"/></svg>', /lab_failure/],
    ['fogli di stile esterni', '<style>@import "https://example.org";</style><p>Prova</p>', /lab_failure/],
    ['troppi canvas', '<p>Prova</p><script>for(let i=0;i<4;i++)document.createElement("canvas").getContext("2d")</script>', /lab_failure/],
  ])('non pubblica una pagina con %s', async (_title, source, error) => {
    await expect(checkLab(source)).rejects.toThrow(error);
  });
});

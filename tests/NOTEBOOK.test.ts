import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NotebookChange } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, createTestHttpsOrigin, type TestEnvironment, type TestHttpsOrigin } from '../packages/testing/src/index';

let environment: TestEnvironment;
let origin: TestHttpsOrigin;
let client: MentatClient;
let fetches = 0;
let edition = 1;

async function project(topic: string) {
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Le fonti', expectedCapabilities: 'Spiegare i passaggi' } });
  await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
  return projectId;
}

function change(projectId: string, change: NotebookChange, commandId = newCommandId()) {
  return client.updateNotebook(projectId, { commandId, change });
}

describe('Notebook personale', () => {
  beforeAll(async () => {
    origin = await createTestHttpsOrigin({ 'lezioni.example.test': '93.184.216.34', 'interno.example.test': '10.22.0.7' }, (request, response) => {
      if (request.url === '/indice') {
        response.writeHead(302, { location: 'https://lezioni.example.test/libro' });
        response.end();
        return;
      }
      if (request.url === '/lezione') fetches++;
      else {
        response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        response.end(`Manuale di officina: edizione ${edition}.`);
        return;
      }
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<title>Dispensa</title><article><h1>Leggi del moto</h1><p>Una massa accelera.</p><a href="/prove">Esempi</a><script>segreto()</script></article>');
    });
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, egress: origin.egress });
    let cookie = '';
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: async (url, init) => {
      const headers = new Headers(init?.headers);
      if (cookie) headers.set('cookie', cookie);
      const response = await fetch(url, { ...init, headers });
      cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie;
      return response;
    } });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'notebook@example.test', password: 'a-long-notebook-password', birthYear: 1985 });
  }, 120_000);

  afterAll(async () => { await environment?.close(); await origin?.close(); }, 60_000);

  it('non crea gli Appunti in lettura, conserva i ritagli concorrenti e rifiuta modifiche superate', async () => {
    const id = await project('Le formule');
    expect(await client.getNotebook(id)).toEqual({ sources: [], marks: [], links: [] });
    const created = await change(id, { action: 'save', expectedVersion: 0, markdown: '' });
    const appunti = () => client.getNotebookDocument(id, created.refs.sourceId!);
    expect(await appunti()).toMatchObject({ title: 'Appunti.md', format: 'appunti', text: '' });
    const before = await appunti();
    const commandId = newCommandId();
    const clip = { action: 'append', markdown: 'Energia $E = mc^2$' } as const;
    const [a, b] = await Promise.all([change(id, clip, commandId), change(id, clip, commandId), change(id, { action: 'append', markdown: '## Massa' })]);
    expect(a).toEqual(b);
    await expect(change(id, { action: 'append', markdown: 'diverso' }, commandId)).rejects.toMatchObject({ status: 409 });
    await expect(change(id, { action: 'save', expectedVersion: before.version, markdown: 'non sostituire' })).rejects.toMatchObject({ status: 409 });
    const edited = await appunti();
    expect(edited.text.split('\n\n').sort()).toEqual(['## Massa', clip.markdown]);
    const start = edited.text.indexOf('Energia');
    await change(id, { action: 'mark', kind: 'highlight', passage: { sourceId: edited.sourceId, version: edited.version, start, end: start + 7 } });
    await change(id, { action: 'save', expectedVersion: edited.version, markdown: `# Relatività\n\n${edited.text}` });
    const moved = await appunti();
    expect((await client.getNotebook(id)).marks).toMatchObject([{ version: moved.version, quote: 'Energia', start: moved.text.indexOf('Energia') }]);
    await change(id, { action: 'remove', sourceId: moved.sourceId, version: moved.version });
    const next = await change(id, clip);
    expect((await client.getNotebookDocument(id, next.refs.sourceId!)).text).toBe(clip.markdown);
    await expect(change(id, { action: 'save', expectedVersion: before.version, markdown: 'scheda precedente' })).rejects.toMatchObject({ status: 409 });
  });

  it('sposta la nota insieme ai pixel quando due immagini con la stessa didascalia si scambiano di posto', async () => {
    const id = await project('Figure');
    const a = '![Figura](data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==)';
    const b = '![Figura](data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUQAOw==)';
    const { refs } = await change(id, { action: 'append', markdown: `${a}\n\n${b}` });
    const page = await client.getNotebookDocument(id, refs.sourceId!);
    await change(id, { action: 'mark', kind: 'note', note: 'Primo esempio', passage: { sourceId: page.sourceId, version: page.version, start: 0, end: 1 } });
    await change(id, { action: 'save', expectedVersion: page.version, markdown: `${b}\n\n${a}` });
    const moved = await client.getNotebookDocument(id, page.sourceId);
    expect(moved.images[1]!.dataUrl).toEqual(page.images[0]!.dataUrl);
    expect((await client.getNotebook(id)).marks).toMatchObject([{ version: moved.version, start: moved.images[1]!.offset, note: 'Primo esempio' }]);
  });

  it('ancora note e segni alla seconda occorrenza UTF-16, li isola dal progetto vicino e li elimina con la fonte', async () => {
    const id = await project('Onde');
    const other = await project('Altra lezione');
    const text = '# Onde\n\nLuce 𝞴 e Luce $c = λν$';
    const { refs } = await change(id, { action: 'import', input: { kind: 'file', name: 'Onde.md', contentBase64: Buffer.from(text).toString('base64') } });
    const doc = await client.getNotebookDocument(id, refs.sourceId!);
    expect(doc.text).toContain('Luce 𝞴 e Luce $c = λν$');
    const start = doc.text.lastIndexOf('Luce');
    const passage = { sourceId: doc.sourceId, version: doc.version, start, end: start + 4 };
    for (const kind of ['highlight', 'underline', 'note'] as const) {
      await change(id, { action: 'mark', passage, kind, ...(kind === 'note' ? { note: 'Collegamento' } : {}) });
    }
    const { marks } = await client.getNotebook(id);
    expect(marks.map((mark) => mark.kind).sort()).toEqual(['highlight', 'note', 'underline']);
    for (const mark of marks) expect(mark).toMatchObject({ ...passage, quote: 'Luce' });
    const markId = marks.find((mark) => mark.kind === 'note')!.markId;
    await expect(client.getNotebookDocument(other, doc.sourceId)).rejects.toMatchObject({ status: 404 });
    await expect(change(other, { action: 'unmark', markId })).rejects.toMatchObject({ status: 404 });
    await expect(change(other, { action: 'mark', passage, kind: 'highlight' })).rejects.toMatchObject({ status: 404 });
    await expect(change(id, { action: 'mark', passage: { ...passage, end: doc.text.length + 1 }, kind: 'highlight' })).rejects.toMatchObject({ status: 400 });
    await change(id, { action: 'editNote', markId, note: 'Frequenza' });
    expect((await client.getNotebook(id)).marks.find((mark) => mark.markId === markId)?.note).toBe('Frequenza');
    await change(id, { action: 'unmark', markId });
    expect((await client.getNotebook(id)).marks.map((mark) => mark.kind).sort()).toEqual(['highlight', 'underline']);
    await change(id, { action: 'remove', sourceId: doc.sourceId, version: doc.version });
    expect(await client.getNotebook(id)).toEqual({ sources: [], marks: [], links: [] });
    await expect(client.getNotebookDocument(id, doc.sourceId)).rejects.toMatchObject({ status: 404 });
  });

  it('N01: non duplica i byte rinominati, neppure con due import concorrenti, e distingue progetto, comando e rimozione', async () => {
    const id = await project('Meccanica');
    const other = await project('Motori');
    const upload = (name: string, text = 'Taratura: 27 bar.') => ({
      action: 'import', input: { kind: 'file', name, contentBase64: Buffer.from(text).toString('base64') },
    } as const);
    const command = newCommandId();
    const a = upload('Manuale.md');
    const [first, retry] = await Promise.all([change(id, a, command), change(id, a, command)]);
    expect(first).toEqual(retry);
    const duplicate = { status: 409, message: expect.stringMatching(/esiste già una copia identica/i), details: { conflictType: 'notebook_duplicate', factId: first.refs.sourceId } };
    await expect(change(id, upload('Altro.txt'))).rejects.toMatchObject(duplicate);
    await expect(change(id, { action: 'import', input: { ...a.input, ocr: false } })).rejects.toMatchObject(duplicate);
    const another = await change(other, a);
    expect(another.refs.sourceId).not.toBe(first.refs.sourceId);
    const b = upload('Manuale.md', 'Taratura: 31 bar.');
    const race = await Promise.allSettled([change(id, b), change(id, b)]);
    expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(race.filter((r) => r.status === 'rejected')).toMatchObject([{ reason: { status: 409, details: { conflictType: 'notebook_duplicate' } } }]);
    const { sources } = await client.getNotebook(id);
    expect(sources).toHaveLength(2);
    expect(sources[0]!.sourceId).toBe(first.refs.sourceId);
    expect((await client.getNotebookDocument(id, sources[1]!.sourceId)).text).toContain('31 bar.');
    await change(id, { action: 'remove', sourceId: sources[0]!.sourceId, version: sources[0]!.version });
    expect(await change(id, a, command)).toEqual(first);
    expect((await client.getNotebook(id)).sources).toEqual([sources[1]]);
    expect((await change(id, a)).refs.sourceId).not.toBe(first.refs.sourceId);
    const paste = { kind: 'text', title: 'Nota', text: 'Taratura: 27 bar.' } as const;
    await change(id, { action: 'import', input: paste });
    await expect(change(id, { action: 'import', input: { ...paste, title: 'Titolo diverso' } })).rejects.toMatchObject({ status: 409 });
    await change(id, { action: 'import', input: { ...paste, text: `${paste.text}\n` } });
    expect((await client.getNotebook(id)).sources).toHaveLength(4);
  });

  it('N01: conta la destinazione HTTPS finale insieme ai byte, non il link iniziale né il solo testo estratto', async () => {
    const id = await project('Aggiornamenti');
    const get = (path: string) => change(id, { action: 'import', input: { kind: 'url', url: `https://lezioni.example.test/${path}` } });
    const first = await get('indice');
    await expect(get('libro#paragrafo')).rejects.toMatchObject({ status: 409, details: { factId: first.refs.sourceId } });
    await get('ristampa');
    edition++;
    const fresh = await get('libro');
    expect((await client.getNotebookDocument(id, first.refs.sourceId!)).text).toContain('edizione 1');
    expect((await client.getNotebookDocument(id, fresh.refs.sourceId!)).text).toContain('edizione 2');
    expect((await client.getNotebook(id)).sources).toHaveLength(3);
  });

  it('archivia una copia della pagina HTTPS senza script, non la scarica di nuovo su replay e rifiuta indirizzi privati', async () => {
    const id = await project('Dinamica');
    const commandId = newCommandId();
    const request = { action: 'import', input: { kind: 'url', url: 'https://lezioni.example.test/lezione' } } as const;
    const first = await change(id, request, commandId);
    expect(await change(id, request, commandId)).toEqual(first);
    const doc = await client.getNotebookDocument(id, first.refs.sourceId!);
    expect(doc.text).toContain('Una massa accelera.');
    expect(doc.text).toContain('Esempi (https://lezioni.example.test/prove)');
    expect(doc.text).not.toContain('segreto');
    await expect(change(id, { action: 'import', input: { kind: 'url', url: 'https://interno.example.test/lezione' } })).rejects.toMatchObject({ status: 400 });
    expect(fetches).toBe(1);
    await change(id, { action: 'append', markdown: '# Riflessioni personali' });
    await environment.runCli(['erase', '--project', id]);
    await expect(client.getNotebook(id)).rejects.toMatchObject({ status: 404 });
    await expect(client.getNotebookDocument(id, doc.sourceId)).rejects.toMatchObject({ status: 404 });
  });
});

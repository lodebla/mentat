import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDatabase } from '../packages/db/src/index';
import type { Conversation, LibraryChange, LibraryItem, TutorBlock } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { artifactAnswer, explainAnswer, type ProviderAnswer } from './e2e/support/fixtb-study';
import { studyEnvironment } from './fixtures/study';

type Study = Awaited<ReturnType<typeof studyEnvironment>>;
type Project = Awaited<ReturnType<Study['project']>>;

const stepsWith = (marker: string) => ({ type: 'steps', steps: [{ text: `${marker}: il primario riceve la scrittura.` }, { text: 'La replica applica il log.' }] });
const compareWith = (marker: string) => ({ type: 'compare', alternatives: [`${marker} sincrona`, 'Asincrona'], criteria: ['Latenza', 'Perdita possibile'], cells: [['Alta', 'Bassa'], ['Nessuna', 'Sì']] });
const listArtifacts = (conceptId: string): ProviderAnswer => ({ name: 'list_artifacts', args: { conceptId } });
const reuse = (message: string, item: LibraryItem, conceptId = 'a'): ProviderAnswer =>
  ({ name: 'artifact', args: { conceptId, intent: 'Riusare', presentation: { message }, artifact: { artifactId: item.id, version: item.version } } });
const blockOf = (entry: Conversation['entries'][number]): TutorBlock => entry.artifacts![0]! as TutorBlock;
/** What a reused copy must keep exactly: everything but its identity and the state of the session that shows it. */
const content = (block: TutorBlock) => { const copy: Record<string, unknown> = { ...block }; for (const key of ['artifactId', 'artifactVersion', 'step', 'version', 'libraryCopy']) delete copy[key]; return copy; };
const save = (block: TutorBlock, overrides: Partial<Record<string, unknown>> = {}) =>
  ({ type: 'save', artifactId: block.artifactId, artifactVersion: block.artifactVersion!, title: 'La replica a passi', language: 'it', confirmed: true, targetId: 'a1', targetRevision: '1', ...overrides }) as LibraryChange;
const link = (item: LibraryItem, type: 'link' | 'unlink' = 'link', target = { targetId: 'a1', targetRevision: '1' }): LibraryChange => ({ type, id: item.id, version: item.version, ...target });

describe('Libreria privata degli artefatti', () => {
  let study: Study;
  let p1: Project;
  let p2: Project;
  beforeEach(async () => {
    study = await studyEnvironment();
    p1 = await study.project('Replica');
    p2 = await study.project('Basi di dati distribuite');
  }, 120_000);
  afterEach(async () => { await study?.close(); }, 60_000);

  const change = (projectId: string, value: LibraryChange) => study.client.changeArtifactLibrary(projectId, { commandId: newCommandId(), change: value });
  const library = (projectId: string) => study.client.getArtifactLibrary(projectId);
  const entry = async (projectId: string, id: string) => (await library(projectId)).entries.find((item) => item.id === id);
  const rejected = (promise: Promise<unknown>, status: number) => expect(promise).rejects.toMatchObject({ status });
  const malformed = (promise: Promise<unknown>) => expect(promise).rejects.toSatisfy((error: unknown) => error instanceof TypeError || (error as { status?: number }).status === 400);
  /** Shows a block in the first project and saves it under a title of its own. */
  const savedBlock = async (artifact: object, title: string) => {
    const block = blockOf(await p1.send('Mostramelo.', artifactAnswer('Eccolo.', artifact)));
    expect(block).toMatchObject({ status: 'ready' });
    await change(p1.projectId, save(block, { title }));
    const item = (await library(p1.projectId)).entries.find((candidate) => candidate.title === title);
    expect(item).toMatchObject({ type: block.type, ownerProjectId: p1.projectId, available: true, bindings: [] });
    return { block, item: item! };
  };

  it('salva solo un blocco confermato sul target e sulla revisione correnti, una volta sola per origine', async () => {
    const block = blockOf(await p1.send('Spiegami a passi.', artifactAnswer('Seguiamo i passi.', stepsWith('LIBRERIA-SAVE'))));
    const empty = await library(p1.projectId);
    expect(empty.entries.filter((item) => item.ownerProjectId === p1.projectId && item.type === 'steps')).toEqual([]);
    expect(empty.targets).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'a1', revision: '1', conceptId: 'a', level: 2 }), expect.objectContaining({ id: 'a2', revision: '1', conceptId: 'a', level: 2 }),
    ]));

    await malformed(change(p1.projectId, save(block, { confirmed: false })));
    await malformed(change(p1.projectId, { type: 'save', artifactId: block.artifactId } as unknown as LibraryChange));
    await malformed(study.client.changeArtifactLibrary(p1.projectId, { commandId: newCommandId(), change: { type: 'publish' } } as never));
    await rejected(change(p1.projectId, save(block, { targetId: 'inesistente' })), 409);
    await rejected(change(p1.projectId, save(block, { targetRevision: '2' })), 409);
    await rejected(change(p1.projectId, save(block, { artifactVersion: block.artifactVersion! + 1 })), 409);
    await rejected(change(randomUUID(), save(block)), 404);
    await rejected(study.client.getArtifactLibrary(randomUUID()), 404);
    const before = await library(p1.projectId);
    expect(before.entries.some((item) => item.title === 'La replica a passi')).toBe(false);

    const first = { commandId: newCommandId(), change: save(block) };
    expect(await study.client.changeArtifactLibrary(p1.projectId, first)).toEqual(await study.client.changeArtifactLibrary(p1.projectId, first));
    await Promise.all([change(p1.projectId, save(block)),change(p1.projectId, save(block))]);
    const saved = (await library(p1.projectId)).entries.filter((item) => item.title === 'La replica a passi');
    expect(saved).toHaveLength(1);
    const item = saved[0]!;
    expect(item).toMatchObject({ type: 'steps', language: 'it', level: 2, ownerProjectId: p1.projectId, available: true, bindings: [], savedByMe: true, useful: 0 });
    expect(item.id).not.toBe(block.artifactId);
    // The private library is the same from every project of the owner; bindings are per project.
    expect(await entry(p2.projectId, item.id)).toEqual(item);

    // Another account sees neither the library nor the projects.
    const other = await study.client.createAccount({ email: 'library-other@example.test', password: 'a-long-library-other-password', birthYear: 1993 });
    const login = await fetch(`${study.environment.baseUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: other.email, password: 'a-long-library-other-password' }) });
    expect(login.status).toBe(200);
    const cookie = login.headers.get('set-cookie')!.split(';', 1)[0]!;
    const stranger = new MentatClient({ baseUrl: study.environment.baseUrl!, fetch: (input, init = {}) => { const headers = new Headers(init.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });
    await rejected(stranger.getArtifactLibrary(p1.projectId), 404);
    await rejected(stranger.getArtifactLibrary(p2.projectId), 404);
    await rejected(stranger.changeArtifactLibrary(p2.projectId, { commandId: newCommandId(), change: link(item) }), 404);
    await rejected(stranger.changeArtifactLibrary(p1.projectId, { commandId: newCommandId(), change: { type: 'remove', id: item.id, version: item.version } }), 404);
    expect(await entry(p2.projectId, item.id)).toEqual(item);
    await change(p1.projectId, { type: 'remove', id: item.id, version: item.version });
  }, 120_000);

  it('conferma solo il titolo effettivamente salvato anche con due comandi concorrenti', async () => {
    const block = blockOf(await p1.send('Confronto.', artifactAnswer('Due opzioni.', compareWith('Conferma'))));
    const titles = ['Rischio di perdita', 'Durata della conferma'];
    const pair = await Promise.allSettled(titles.map((title) => change(p1.projectId, save(block, { title }))));
    const [item] = (await library(p1.projectId)).entries;
    expect(pair.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    expect(item!.title).toBe(titles[pair.findIndex((outcome) => outcome.status === 'fulfilled')]);
    expect(pair.find((outcome) => outcome.status === 'rejected')).toMatchObject({
      reason: { status: 409, details: { conflictType: 'library_item_exists' } },
    });
    await change(p1.projectId, save(block, { title: ` ${item!.title} `, language: 'IT' }));
    expect((await library(p1.projectId)).entries).toEqual([item]);
    await change(p1.projectId, save(block, { title: 'Rischio', language: 'it-CH' }));
    expect((await library(p1.projectId)).entries.map((row) => row.language).sort()).toEqual(['it', 'it-ch']);
  }, 120_000);

  it('rende il contenuto disponibile al Tutor di un altro progetto solo dopo il collegamento esplicito, e solo per quel concetto, come copia locale indipendente', async () => {
    const marker = 'LIBRERIA-REUSE';
    const { block: source, item } = await savedBlock(stepsWith(marker), 'Passi da riusare');
    await study.client.recordArtifactInteraction(p1.projectId, { sessionId: p1.sessionId, commandId: newCommandId(), artifactId: source.artifactId, step: 2 });

    // Not linked: the second project's Tutor neither lists nor reuses it.
    let from = study.requests.length;
    expect((await p2.send('Che cosa abbiamo già?', listArtifacts('a'), explainAnswer('Niente di pronto.'))).text).toBe('Niente di pronto.');
    const unlinked = await p2.send('Riusa quello.', reuse('Dalla libreria.', item), explainAnswer('Non lo posso usare.'));
    expect(unlinked.text).toBe('Non lo posso usare.');
    expect(unlinked.artifacts ?? []).toEqual([]);
    expect(study.requests.slice(from).join('')).not.toContain(marker);
    expect(study.requests.slice(from, from + 2).join('')).not.toContain(item.id);

    await rejected(change(p1.projectId, link(item)), 409);
    await rejected(change(p2.projectId, { ...link(item), version: item.version + 1 } as LibraryChange), 409);
    await rejected(change(p2.projectId, link(item, 'link', { targetId: 'a1', targetRevision: '2' })), 409);
    await rejected(change(p2.projectId, link(item, 'link', { targetId: 'inesistente', targetRevision: '1' })), 409);
    await rejected(change(p2.projectId, { ...link(item), id: randomUUID() } as LibraryChange), 409);
    await rejected(change(randomUUID(), link(item)), 404);
    await malformed(change(p2.projectId, { type: 'link', id: item.id } as unknown as LibraryChange));
    expect((await entry(p2.projectId, item.id))!.bindings).toEqual([]);

    await change(p2.projectId, link(item));
    const linked = (await entry(p2.projectId, item.id))!;
    expect(linked.bindings).toEqual([{ targetId: 'a1', targetRevision: '1' }]);
    expect(linked).toMatchObject({ version: item.version, fingerprint: item.fingerprint, available: true });
    expect((await entry(p1.projectId, item.id))!.bindings).toEqual([]);

    // Another concept of the same project does not see it.
    const onA = (await study.client.getProject(p2.projectId)).focus;
    await study.client.activateSession(p2.projectId, { commandId: newCommandId(), expectedActivationVersion: onA.activationVersion, nodeId: 'b' });
    const beta = (message: string): ProviderAnswer => ({ name: 'explain', args: { conceptId: 'b', intent: 'Rispondere', presentation: { message } } });
    from = study.requests.length;
    expect((await p2.send('Che cosa c’è per Beta?', listArtifacts('b'), beta('Niente per Beta.'))).text).toBe('Niente per Beta.');
    expect(study.requests.slice(from, from + 2).join('')).not.toContain(item.id);
    expect((await p2.send('Usalo qui.', reuse('Su Beta.', item, 'b'), beta('Non vale per Beta.'))).artifacts ?? []).toEqual([]);
    const onB = (await study.client.getProject(p2.projectId)).focus;
    await study.client.activateSession(p2.projectId, { commandId: newCommandId(), expectedActivationVersion: onB.activationVersion, nodeId: 'a' });
    expect((await study.client.getProject(p2.projectId)).focus.activeSessionId).toBe(p2.sessionId);

    from = study.requests.length;
    // The destination may be ready while another command still owns the original. Wait without a second model call.
    const db = createDatabase(study.environment.databaseUrl).pool;
    const lock = await db.connect();
    const held = Promise.withResolvers<void>();
    const pending = p2.send('Riprendi la libreria.', listArtifacts('a'), { ...reuse('Dalla tua libreria.', item), hold: held.promise });
    try {
      await expect.poll(() => study.requests.length).toBe(from + 2);
      await lock.query('BEGIN');
      await lock.query('SELECT 1 FROM projects WHERE id=$1 FOR UPDATE', [p1.projectId]);
      held.resolve();
      await expect.poll(async () => (await lock.query(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
        WHERE datname=current_database() AND pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS waiting`)).rows[0].waiting).toBe(true);
    } finally {
      held.resolve();
      await lock.query('ROLLBACK');
      lock.release();
      await db.end();
    }
    const reused = await pending;
    expect(study.requests).toHaveLength(from + 2);
    expect(study.requests.slice(from + 1).join('')).toContain(item.id);
    // Ready in the same turn although no artifact generator is configured: the copy comes from the stored version.
    const copy = blockOf(reused);
    expect(copy).toMatchObject({ type: 'steps', status: 'ready', libraryCopy: true });
    expect((await entry(p1.projectId, item.id))!.uses).toBe(1);
    await rejected(change(p2.projectId, save(copy)), 409);
    expect([source.artifactId, item.id]).not.toContain(copy.artifactId);
    expect(content(copy)).toEqual(content(source));
    expect(copy).not.toHaveProperty('step');
    expect((await entry(p1.projectId, item.id))!.version).toBe(item.version);

    // Interaction state belongs to each presentation.
    await study.client.recordArtifactInteraction(p2.projectId, { sessionId: p2.sessionId, commandId: newCommandId(), artifactId: copy.artifactId, step: 1 });
    const shown = async (projectId: string, artifactId: string) => (await study.client.getProject(projectId)).conversation!.entries.flatMap((e) => e.artifacts ?? []).find((b) => b.artifactId === artifactId);
    expect(await shown(p1.projectId, source.artifactId)).toMatchObject({ step: 2 });
    expect(await shown(p2.projectId, copy.artifactId)).toMatchObject({ step: 1 });
    expect(await shown(p1.projectId, copy.artifactId)).toBeUndefined();

    await change(p2.projectId, { type: 'feedback', id: item.id, version: item.version, useful: true });
    expect(await entry(p1.projectId, item.id)).toMatchObject({ useful: 1, version: item.version, fingerprint: item.fingerprint });

    // Revoked, the Tutor can no longer use it; linked again, it can.
    await change(p2.projectId, link(item, 'unlink'));
    expect((await entry(p2.projectId, item.id))!.bindings).toEqual([]);
    expect((await p2.send('Ancora quello.', reuse('Di nuovo.', item), explainAnswer('Non è più collegato.'))).artifacts ?? []).toEqual([]);
    const local = { ...item, id: copy.artifactId, version: copy.artifactVersion! };
    const retry = await p2.send('Ripeti la copia.', reuse('Ancora la copia.', local), explainAnswer('Non è più collegata.'));
    expect(retry.artifacts ?? []).toEqual([]);
    expect(await shown(p2.projectId, copy.artifactId)).toMatchObject({ step: 1 });
    await change(p2.projectId, link(item));
    expect(blockOf(await p2.send('Ora sì.', reuse('Eccolo di nuovo.', item)))).toMatchObject({ type: 'steps', status: 'ready' });
    expect((await entry(p2.projectId, item.id))!.version).toBe(item.version);

    await study.client.recordArtifactInteraction(p2.projectId, { commandId: newCommandId(), artifactId: copy.artifactId,
      version: copy.artifactVersion!, kind: 'report', value: { reason: 'wrong' } });
    expect(await entry(p2.projectId, item.id)).toMatchObject({ available: false });
    expect(await entry(p1.projectId, item.id)).toMatchObject({ available: true });
    await rejected(change(p2.projectId, link(item)), 409);
    from = study.requests.length;
    const afterReport = await p2.send('Ancora disponibile?', listArtifacts('a'), reuse('Non va riproposto.', item), explainAnswer('Non disponibile.'));
    expect(afterReport.artifacts ?? []).toEqual([]);
    expect(study.requests[from]).not.toContain(item.id);

    // Only the owner project removes it; the second project keeps its own copy, and a later save cannot reinstate old permissions.
    await rejected(change(p2.projectId, { type: 'remove', id: item.id, version: item.version }), 409);
    await change(p1.projectId, { type: 'remove', id: item.id, version: item.version });
    expect(await entry(p1.projectId, item.id)).toBeUndefined();
    expect(await entry(p2.projectId, item.id)).toBeUndefined();
    const kept = await shown(p2.projectId, copy.artifactId);
    expect(kept).toMatchObject({ step: 1 });
    expect(content(kept as TutorBlock)).toEqual({ ...content(source), status: 'reported' });
    await change(p1.projectId, save(source));
    const again = (await library(p2.projectId)).entries.find((row) => row.fingerprint === item.fingerprint)!;
    expect(again.id).not.toBe(item.id);
    expect(again.bindings).toEqual([]);
    expect(again.available).toBe(false);
    await rejected(change(p2.projectId, link(again)), 409);
    await rejected(change(p2.projectId, link(item)), 409);
    expect((await p2.send('E adesso?', reuse('Ancora.', item), explainAnswer('Non c’è più.'))).artifacts ?? []).toEqual([]);
    expect((await library(p1.projectId)).entries.some((candidate) => candidate.id === item.id)).toBe(false);
  }, 120_000);

  it('limita la copertura agli obiettivi collegati alla stessa voce e i giudizi al progetto che ha ricevuto la copia', async () => {
    const { item } = await savedBlock(stepsWith('Conferma'), 'Decisione a quorum');
    const other = await savedBlock(compareWith('Tempi'), 'Tempi di risposta');
    const target = { targetId: 'a2', targetRevision: '1' };
    const vote = { type: 'feedback', id: item.id, version: item.version, useful: true } as const;
    await rejected(change(p1.projectId, vote), 409);
    await rejected(change(p2.projectId, vote), 409);
    await change(p2.projectId, link(item));
    await change(p2.projectId, link(other.item, 'link', target));
    await rejected(change(p2.projectId, vote), 409);
    const claim = (targetIds: string[]) => {
      const answer = reuse('Riprendiamo i passaggi.', item);
      return { ...answer, args: { ...answer.args, targetIds } };
    };
    const db = createDatabase(study.environment.databaseUrl).pool;
    try {
      const coverage = async () => (await db.query(`SELECT covered_target_ids FROM tutor_entries
        WHERE project_id=$1 AND author='tutor' ORDER BY seq DESC LIMIT 1`, [p2.projectId])).rows[0].covered_target_ids;
      for (const ids of [['a2'], ['a1', 'a2']]) {
        const answer = await p2.send('Rivediamo la regola.', claim(ids), explainAnswer('Serve un altro esempio.'));
        expect(answer.text).toBe('Serve un altro esempio.');
        expect(await coverage()).toEqual([]);
      }
      expect(await entry(p2.projectId, item.id)).toMatchObject({ uses: 0, useful: 0 });
      await change(p2.projectId, link(item, 'link', target));
      const from = study.requests.length;
      const shown = await p2.send('E ora?', claim(['a1', 'a2']));
      expect(blockOf(shown)).toMatchObject({ type: 'steps', libraryCopy: true });
      expect(await coverage()).toEqual(['a1', 'a2']);
      expect(study.requests).toHaveLength(from + 1);
      const prompt = study.requests[from]!.replaceAll('\\"', '"');
      for (const id of ['a1', 'a2']) expect(prompt).toContain(`"targetId":"${id}"`);
      await change(p2.projectId, link(item, 'unlink', target));
      await change(p2.projectId, link(item, 'unlink'));
      expect(await entry(p2.projectId, item.id)).toMatchObject({ bindings: [], usedHere: true });
      expect(await entry(p1.projectId, item.id)).not.toHaveProperty('usedHere');
      await rejected(change(p1.projectId, vote), 409);
      await rejected(change(p2.projectId, { ...vote, id: other.item.id }), 409);
      await change(p2.projectId, vote);
      expect(await entry(p1.projectId, item.id)).toMatchObject({ uses: 1, useful: 1 });
      await change(p2.projectId, { ...vote, useful: false });
      expect(await entry(p1.projectId, item.id)).toMatchObject({ uses: 1, useful: 0 });
    } finally { await db.end(); }
  }, 120_000);

  it('non reinvia un riassunto ritirato tra due richieste né ne conserva il testo nella traccia', async () => {
    const marker = 'LIBRERIA-PRIMA-DEL-429';
    const { item } = await savedBlock(stepsWith(marker), 'Prima del rifiuto');
    await change(p2.projectId, link(item));
    const first = study.requests.length;
    const held = Promise.withResolvers<void>();
    const pending = p2.send('Cosa ci rimane?', { ...explainAnswer('Non inviata.'), rateLimited: true, hold: held.promise }, explainAnswer('Riproviamo senza.'));
    try {
      await expect.poll(() => study.requests[first]).toContain(marker);
      await change(p1.projectId, { type: 'remove', id: item.id, version: item.version });
    } finally { held.resolve(); }
    expect((await pending).text).toBe('Riproviamo senza.');
    expect(study.requests[first + 1]).not.toContain(marker);
    expect(study.requests[first + 1]).not.toContain(item.id);
    const pool = createDatabase(study.environment.databaseUrl).pool;
    try {
      const trace = await pool.query(`SELECT a.trace FROM provider_attempts a JOIN tutor_turns t ON t.id=a.tutor_turn_id WHERE t.project_id=$1`, [p2.projectId]);
      expect(trace.rows).toHaveLength(2);
      expect(JSON.stringify(trace.rows)).not.toContain(marker);
    } finally { await pool.end(); }
  }, 120_000);

  it.each(['spiegazione', 'copia', 'lettura'])('interrompe il vecchio turno anche dopo aver ricollegato la stessa voce: %s', async (kind) => {
    const { item } = await savedBlock(stepsWith('RIFERIMENTO-RITIRATO'), 'Da riconsiderare');
    const expired = 'Risposta preparata prima della revoca.';
    await change(p2.projectId, link(item));
    const held = Promise.withResolvers<void>();
    const start = study.requests.length;
    try {
      const answer = kind === 'lettura' ? listArtifacts('a') : kind === 'copia' ? reuse(expired, item) : explainAnswer(expired);
      await p2.begin('Riprendi la regola.', { ...answer, hold: held.promise });
      await expect.poll(() => study.requests[start]).toContain(item.id);
      await change(p2.projectId, link(item, 'unlink'));
      await change(p2.projectId, link(item));
    } finally { held.resolve(); }
    const chat = async () => (await study.client.getProject(p2.projectId)).conversation!;
    await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('failed');
    const failed = await chat();
    expect(failed.message).toContain('libreria');
    expect(failed.entries.some((e) => e.text === expired)).toBe(false);
    expect(study.requests).toHaveLength(start + 1);
    expect((await entry(p2.projectId, item.id))!.uses).toBe(0);
    const pool = createDatabase(study.environment.databaseUrl).pool;
    try {
      const rows = await pool.query('SELECT raw_output,partial_text,trace FROM provider_attempts WHERE tutor_turn_id=$1', [failed.turnId]);
      expect(JSON.stringify(rows.rows)).not.toContain(expired);
    } finally { await pool.end(); }
    expect(blockOf(await p2.send('Riproviamo.', reuse('Ecco una nuova copia.', item)))).toMatchObject({ libraryCopy: true });
  }, 120_000);

  it('dopo un 429 conserva solo il collegamento ininterrotto e non accredita quello ricreato', async () => {
    const { item } = await savedBlock(stepsWith('REPLICA-CONFERMATA'), 'Regola di conferma');
    await change(p2.projectId, link(item));
    await change(p2.projectId, link(item, 'link', { targetId: 'a2', targetRevision: '1' }));
    const claim = (target: string) => {
      const copy = reuse(`Esempio per ${target}.`, item);
      return { ...copy, args: { ...copy.args, targetIds: [target] } };
    };
    const held = Promise.withResolvers<void>();
    const start = study.requests.length;
    const pending = p2.send('Quale regola?', { ...explainAnswer('Non inviata.'), rateLimited: true, hold: held.promise }, claim('a1'), claim('a2'));
    try {
      await expect.poll(() => study.requests[start]).toContain(item.id);
      await change(p2.projectId, link(item, 'unlink'));
      await change(p2.projectId, link(item));
    } finally { held.resolve(); }
    const answer = await pending;
    expect(answer.text).toBe('Esempio per a2.');
    expect(blockOf(answer)).toMatchObject({ libraryCopy: true });
    const retry = study.requests[start + 1]!.replaceAll('\\"', '"');
    expect(retry).toContain('REPLICA-CONFERMATA');
    expect(retry).not.toContain('"objective":"Alfa 1"');
    expect(retry).toContain('"objective":"Alfa 2"');
    expect((await entry(p2.projectId, item.id))!.uses).toBe(1);
  }, 120_000);

  it('non offre una previsione se si cancella la chat con la sola scelta; le revisioni restano distinte', async () => {
    const block = blockOf(await p1.send('Proviamo.', artifactAnswer('Prevedi la risposta.', {
      type: 'predict', question: 'Quando risponde la replica?', options: ['Prima', 'Dopo'], reveal: { text: 'Dopo la scrittura.' },
    })));
    const focus = (await study.client.getProject(p1.projectId)).focus;
    const session = (await study.client.activateSession(p1.projectId, { commandId: newCommandId(), expectedActivationVersion: focus.activationVersion, nodeId: 'a', newChat: true })).refs.sessionId!;
    const local = blockOf(await p1.send('Ancora.', { name: 'artifact', args: { conceptId: 'a', intent: 'Riprova', presentation: { message: 'Ripeti.' },
      artifact: { artifactId: block.artifactId, version: block.artifactVersion } } }));
    expect(local.artifactId).toBe(block.artifactId);
    await study.client.recordArtifactInteraction(p1.projectId, { sessionId: session, commandId: newCommandId(), artifactId: block.artifactId, choice: 2 });
    await change(p1.projectId, save(block));
    const item = (await library(p1.projectId)).entries[0]!;
    await change(p2.projectId, link(item));
    const pool = createDatabase(study.environment.databaseUrl).pool;
    try {
      await pool.query(`UPDATE project_roadmaps SET proposal=jsonb_set(proposal,'{targets,0,revision}','"2"'::jsonb) WHERE project_id=$1 AND status='approved'`, [p2.projectId]);
    } finally { await pool.end(); }
    await change(p2.projectId, link(item, 'link', { targetId: 'a1', targetRevision: '2' }));
    await change(p2.projectId, link(item, 'unlink'));
    expect((await entry(p2.projectId, item.id))!.bindings).toEqual([{ targetId: 'a1', targetRevision: '2' }]);
    expect(await entry(p2.projectId, item.id)).toMatchObject({ available: true });
    expect(await study.environment.runCli(['erase','--session', session])).toBe('Session erased.');
    expect(await entry(p2.projectId, item.id)).toMatchObject({ available: false });
    const from = study.requests.length;
    await p2.send('Che cosa resta?', listArtifacts('a'), explainAnswer('Nessuna previsione.'));
    expect(study.requests.slice(from).join('')).not.toContain(item.id);
  }, 120_000);

  it('non offre un contenuto segnalato né quello di una sessione cancellata', async () => {
    const { block: reported, item } = await savedBlock(compareWith('LIBRERIA-REPORT'), 'Confronto segnalato');
    await study.client.recordArtifactInteraction(p1.projectId, { commandId: newCommandId(), artifactId: reported.artifactId, version: reported.artifactVersion!, kind: 'report', value: { reason: 'wrong' } });
    expect(await entry(p1.projectId, item.id)).toMatchObject({ available: false });
    await rejected(change(p2.projectId, link(item)), 409);
    expect((await p2.send('Usa il confronto.', reuse('Confronto.', item), explainAnswer('Non disponibile.'))).artifacts ?? []).toEqual([]);
    await change(p1.projectId, { type: 'remove', id: item.id, version: item.version });

    const flagged = blockOf(await p1.send('Un altro.', artifactAnswer('Altri passi.', stepsWith('LIBRERIA-FLAGGED'))));
    await study.client.recordArtifactInteraction(p1.projectId, { commandId: newCommandId(), artifactId: flagged.artifactId, version: flagged.artifactVersion!, kind: 'report', value: { reason: 'wrong' } });
    await rejected(change(p1.projectId, save(flagged)), 409);

    // Erasing the session that holds the origin takes the content out of the library and out of every Tutor that had it linked.
    const marker = 'LIBRERIA-ERASED';
    const focus = (await study.client.getProject(p1.projectId)).focus;
    const session = (await study.client.activateSession(p1.projectId, { commandId: newCommandId(), expectedActivationVersion: focus.activationVersion, nodeId: 'a', newChat: true })).refs.sessionId!;
    const { item: erasable } = await savedBlock(stepsWith(marker), 'Passi cancellati');
    await change(p2.projectId, link(erasable));
    expect(await study.environment.runCli(['erase', '--session', session])).toBe('Session erased.');
    expect((await entry(p1.projectId, erasable.id))?.available ?? false).toBe(false);
    expect(JSON.stringify(await library(p2.projectId))).not.toContain(marker);
    const from = study.requests.length;
    expect((await p2.send('Usa i passi.', listArtifacts('a'), reuse('Cancellati.', erasable), explainAnswer('Non ci sono più.'))).artifacts ?? []).toEqual([]);
    expect(study.requests.slice(from).join('')).not.toContain(marker);
  }, 120_000);
});

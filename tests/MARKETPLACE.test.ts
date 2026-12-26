import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PathSelection } from '../packages/contract/src/index';
import { createDatabase } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { artifactAnswer } from './e2e/support/fixtb-study';
import { studyEnvironment } from './fixtures/study';

type Study = Awaited<ReturnType<typeof studyEnvironment>>;
let study: Study;
let admin: MentatClient;
let reader: MentatClient;
let other: MentatClient;
let base: string;

function session() {
  let cookie = '';
  const request: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    if (cookie) headers.set('cookie', cookie);
    headers.set('origin', base);
    const response = await fetch(input, { ...init, headers });
    const token = response.headers.get('set-cookie');
    if (token) cookie = token.split(';', 1)[0]!;
    return response;
  };
  return { client: new MentatClient({ baseUrl: base, fetch: request }), request };
}

async function submit(selection: PathSelection) {
  const { digest } = await admin.previewPath(selection);
  return admin.publishPath({ commandId: newCommandId(), selection, digest, rightsConfirmed: true, allowPersonalCopies: true });
}

beforeAll(async () => {
  study = await studyEnvironment();
  admin = study.client;
  base = study.environment.baseUrl!;
  const password = 'a-local-marketplace-password';
  const learner = async (email: string) => {
    await admin.createAccount({ email, password, birthYear: 1996 });
    const { client } = session();
    await client.login({ identifier: email, password });
    return client;
  };
  reader = await learner('reader@example.test');
  other = await learner('other@example.test');
}, 145_000);

async function example(topic: string) {
  const { projectId } = await study.project(topic);
  await admin.updateNotebook(projectId, { commandId: newCommandId(), change: { action: 'import', input: {
    kind: 'text', title: 'Dispensa', text: 'Quanto distano i valori dalla media?' } } });
  await admin.updateNotebook(projectId, { commandId: newCommandId(), change: { action: 'save', expectedVersion: 0, markdown: 'Riflessione riservata.' } });
  const files = (await admin.getNotebook(projectId)).sources;
  const { sourceId, version } = files.find(item => item.title === 'Dispensa')!;
  const notes = files.find(item => item.format === 'appunti')!;
  const privatePage = { sourceId: notes.sourceId, version: notes.version };
  const pick: PathSelection = { projectId, roadmapVersion: (await admin.getProject(projectId)).roadmap!.version,
    title: 'Statistica con esempi', summary: 'Confrontare due serie.', byline: 'Laboratorio', language: 'it',
    guide: 'Inizia dalla dispensa.', sources: [{ sourceId, version }], artifacts: [], links: [],
    exercises: [{ conceptId: 'a', prompt: 'La media basta?', explanation: 'No, confronta anche la dispersione.' }] };
  return { pick, privatePage };
}

afterAll(async () => { await study?.close(); });

describe('edizioni interne all’istanza', () => {
  it('nessuna anteprima altrui, nessuna nota privata, chiave in un link o consenso implicito', async () => {
    const { pick, privatePage } = await example('Descrivere la dispersione');
    const before = (await admin.getMarketplace()).mine;
    expect((await fetch(`${base}/api/marketplace`)).status).toBe(401);
    await expect(reader.previewPath(pick)).rejects.toMatchObject({ status: 409 });
    const no = (change: Partial<PathSelection>) => expect(admin.previewPath({ ...pick, ...change })).rejects.toMatchObject({ status: 409 });
    await no({ sources: [privatePage] });
    await no({ sources: [{ ...pick.sources[0]!, version: pick.sources[0]!.version + 1 }] });
    for (const url of ['https://[::1]/', 'https://other.example.test/?api_key=xyz', 'https://other.example.test/#access_token=xyz']) {
      await no({ links: [{ title: 'Testo', url, reason: 'Una risorsa' }] });
    }
    await expect(admin.previewPath({ ...pick, links: [{ title: ' DISPENSA ', url: 'https://other.example.test/', reason: 'Una risorsa' }] }))
      .rejects.toMatchObject({ status: 422, code: 'path_material_refused' });
    const { digest, template } = await admin.previewPath(pick);
    expect(template.sources).toEqual([{ format: 'text', title: 'Dispensa', text: 'Quanto distano i valori dalla media?' }]);
    for (const hidden of [pick.projectId, privatePage.sourceId, pick.sources[0]!.sourceId, 'Riflessione riservata', 'studio@example.test']) {
      expect(JSON.stringify(template)).not.toContain(hidden);
    }
    const { client, request } = session();
    await client.login({ identifier: 'studio@example.test', password: 'a-good-test-password' });
    const submission = { commandId: newCommandId(), selection: pick, digest, rightsConfirmed: true, allowPersonalCopies: true } as const;
    for (const change of [{ allowPersonalCopies: false }, { rightsConfirmed: false }, { template }]) {
      expect((await request(`${base}/api/marketplace/publish`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...submission, ...change }) })).status).toBe(400);
    }
    await expect(admin.publishPath({ ...submission, selection: { ...pick, title: 'Mai vista' } })).rejects.toMatchObject({ status: 409 });
    expect((await admin.getMarketplace()).mine).toEqual(before);
  });

  it('due invii simultanei valgono una sola proposta; il rifiuto e la motivazione rimangono privati', async () => {
    const { pick } = await example('Confrontare le medie');
    const { digest } = await admin.previewPath(pick);
    const data = { digest, selection: pick, commandId: newCommandId(), rightsConfirmed: true, allowPersonalCopies: true } as const;
    const [a, b] = await Promise.all([admin.publishPath(data), admin.publishPath(data)]);
    expect(a).toEqual(b);
    expect(a.state).toBe('pending');
    expect((await admin.getMarketplace()).moderation).toEqual([a]);
    expect(await reader.getMarketplace()).toMatchObject({ catalog: [], mine: [], moderation: [], canModerate: false });
    const releaseId = a.releaseId;
    await expect(reader.getPathRelease(releaseId)).rejects.toMatchObject({ status: 404 });
    await expect(reader.decidePath({ action: 'approve', releaseId })).rejects.toMatchObject({ status: 403 });
    await expect(reader.decidePath({ action: 'withdraw', releaseId })).rejects.toMatchObject({ status: 409 });
    await expect(reader.adoptPath({ commandId: newCommandId(), releaseId, follow: true, topic: 'In attesa' })).rejects.toMatchObject({ status: 409 });
    await expect(admin.publishPath({ ...data, commandId: newCommandId() })).rejects.toMatchObject({ status: 409 });
    const reason = 'Aggiungi due serie da confrontare.';
    await admin.decidePath({ releaseId, action: 'reject', reason });
    expect((await admin.getPathRelease(releaseId)).card).toMatchObject({ reason, state: 'rejected' });
    expect((await admin.publishPath(data)).state).toBe('rejected');
    expect(JSON.stringify(await reader.getMarketplace())).not.toContain(reason);
  });

  it('una nuova edizione va adottata a parte; il ritiro e l’archiviazione non toccano copie e appunti del lettore', async () => {
    const { pick } = await example('Interpretare la varianza');
    const v1 = await submit({ ...pick, guide: 'Confronta 1, 5 e 3, 3.' });
    await admin.decidePath({ action: 'approve', releaseId: v1.releaseId });
    const published = (await reader.getMarketplace()).catalog;
    expect(published).toMatchObject([{ releaseId: v1.releaseId, mine: false, state: 'published' }]);
    const request = { commandId: newCommandId(), releaseId: v1.releaseId, follow: true, topic: 'Studio personale' };
    const { projectId } = await reader.adoptPath(request);
    await reader.updateNotebook(projectId, { commandId: newCommandId(), change: { action: 'save', expectedVersion: 0, markdown: 'La mia soluzione' } });
    const materials = await reader.getPathMaterials(projectId);
    await expect(admin.getPathMaterials(projectId)).rejects.toMatchObject({ status: 404 });
    await expect(other.followPath({ projectId, follow: false })).rejects.toMatchObject({ status: 409 });
    await expect(reader.previewPath({ ...pick, projectId, sources: [] })).rejects.toMatchObject({ status: 409 });
    const v2 = await submit({ ...pick, title: 'Esempi aggiornati', exercises: [] });
    expect((await reader.getMarketplace()).catalog).toEqual(published);
    await admin.decidePath({ action: 'approve', releaseId: v2.releaseId });
    expect((await reader.getMarketplace()).copies).toMatchObject([{ projectId, following: true, edition: v1.edition,
      latest: { releaseId: v2.releaseId, edition: v2.edition } }]);
    expect((await admin.getPathRelease(v1.releaseId)).card.state).toBe('superseded');
    await expect(reader.getPathRelease(v1.releaseId)).rejects.toMatchObject({ status: 404 });
    await expect(reader.adoptPath({ ...request, commandId: newCommandId() })).rejects.toMatchObject({ status: 409 });
    expect((await reader.followPath({ projectId, follow: false })).following).toBe(false);
    expect((await reader.followPath({ projectId, follow: true })).following).toBe(true);
    const v2Request = { ...request, commandId: newCommandId(), releaseId: v2.releaseId, topic: 'Secondo percorso' };
    const next = await reader.adoptPath(v2Request);
    expect(next.projectId).not.toBe(projectId);
    expect((await reader.getPathMaterials(next.projectId)).exercises).toEqual([]);
    await admin.decidePath({ action: 'withdraw', releaseId: v2.releaseId });
    expect((await reader.getMarketplace()).catalog).toEqual([]);
    expect(await reader.adoptPath(v2Request)).toEqual(next);
    const archived = await submit({ ...pick, title: 'Da archiviare' });
    await admin.decidePath({ action: 'approve', releaseId: archived.releaseId });
    const pending = await submit({ ...pick, title: 'Da controllare ancora' });
    await admin.archiveProject(pick.projectId, { commandId: newCommandId() });
    await expect(admin.decidePath({ action: 'approve', releaseId: pending.releaseId })).rejects.toMatchObject({ status: 409 });
    await expect(reader.adoptPath({ ...request, commandId: newCommandId(), releaseId: archived.releaseId })).rejects.toMatchObject({ status: 409 });
    expect((await reader.getMarketplace()).catalog).toEqual([]);
    expect((await reader.followPath({ projectId, follow: false })).following).toBe(false);
    expect(await reader.getPathMaterials(projectId)).toEqual(materials);
    const file = (await reader.getNotebook(projectId)).sources.find(item => item.format === 'appunti')!;
    expect((await reader.getNotebookDocument(projectId, file.sourceId)).text).toBe('La mia soluzione');
    expect((await other.getMarketplace()).copies).toEqual([]);
    // Restoring is a lifecycle event, not an instruction to re-publish an edition already withdrawn.
    const db = createDatabase(study.environment.databaseUrl);
    try {
      await db.pool.query(`INSERT INTO object_lifecycle_events (project_id,object_type,object_id,transition,command_id,occurred_at)
        VALUES ($1,'project',$1::uuid::text,'restored',$2,now())`, [pick.projectId, newCommandId()]);
      expect((await reader.getMarketplace()).catalog).toMatchObject([{ releaseId: archived.releaseId }]);
      await admin.decidePath({ action: 'withdraw', releaseId: archived.releaseId });
      expect((await reader.getMarketplace()).catalog).toEqual([]);
      expect(await reader.getPathMaterials(projectId)).toEqual(materials);
    } finally { await db.pool.end(); }
  });

  it('cancellare la sessione elimina le edizioni derivate anche se la voce è stata rimossa dalla libreria', async () => {
    const project = await study.project('Medie pesate');
    const { projectId, sessionId } = project;
    const entry = await project.send('Come si procede?', artifactAnswer('Due passi.', {
      type: 'steps', steps: [{ text: 'Somma i prodotti per i pesi.' }, { text: 'Dividi per la somma dei pesi.' }],
    }));
    const block = entry.artifacts![0]!;
    await admin.changeArtifactLibrary(projectId, { commandId: newCommandId(), change: {
      type: 'save', artifactId: block.artifactId, artifactVersion: block.artifactVersion!, title: 'Due passi',
      language: 'it', confirmed: true, targetId: 'a1', targetRevision: '1',
    } });
    const { id, version, fingerprint } = (await admin.getArtifactLibrary(projectId)).entries.find(item => item.ownerProjectId === projectId)!;
    const selection: PathSelection = { projectId, roadmapVersion: (await admin.getProject(projectId)).roadmap!.version,
      title: 'Medie pesate', summary: 'Come applicare i pesi.', byline: 'Laboratorio', language: 'it',
      guide: '', sources: [], artifacts: [{ id, fingerprint }], links: [], exercises: [] };
    const { releaseId } = await submit(selection);
    await admin.decidePath({ action: 'approve', releaseId });
    const pending = await submit(selection);
    const adoption = { commandId: newCommandId(), releaseId, follow: true, topic: 'Pesi' };
    const copy = await reader.adoptPath(adoption);
    const original = (await reader.getPathRelease(releaseId)).template.artifacts;
    expect(original).toMatchObject([{ title: 'Due passi' }]);
    await admin.changeArtifactLibrary(projectId, { commandId: newCommandId(), change: { type: 'remove', id, version } });
    await study.environment.runCli(['erase', '--session', sessionId]);
    await expect(reader.getPathRelease(releaseId)).rejects.toMatchObject({ status: 404 });
    await expect(admin.getPathRelease(pending.releaseId)).rejects.toMatchObject({ status: 404 });
    await expect(other.adoptPath({ ...adoption, commandId: newCommandId() })).rejects.toMatchObject({ status: 409 });
    expect((await reader.getPathMaterials(copy.projectId)).artifacts).toEqual(original);
    const next = await submit({ ...selection, artifacts: [] });
    expect(next.edition).toBeGreaterThan(pending.edition);
  });

  it('archiviare una copia nasconde anche il suo dettaglio', async () => {
    const { pick } = await example('Copia archiviata');
    const { releaseId } = await submit(pick);
    await admin.decidePath({ action: 'approve', releaseId });
    const { projectId } = await other.adoptPath({ commandId: newCommandId(), releaseId, follow: false, topic: 'Da archiviare' });
    expect((await other.getPathMaterials(projectId)).title).toBe(pick.title);
    await other.archiveProject(projectId, { commandId: newCommandId() });
    expect((await other.getMarketplace()).copies.some(item => item.projectId === projectId)).toBe(false);
    await expect(other.getPathMaterials(projectId)).rejects.toMatchObject({ status: 404 });
  });

  it('un comando di pubblicazione non può anche adottare un percorso e viceversa', async () => {
    const { pick } = await example('Comandi distinti');
    const { digest } = await admin.previewPath(pick);
    const submission = { commandId: newCommandId(), selection: pick, digest, rightsConfirmed: true, allowPersonalCopies: true } as const;
    const { releaseId } = await admin.publishPath(submission);
    await admin.decidePath({ action: 'approve', releaseId });
    const adoption = { commandId: newCommandId(), releaseId, follow: false, topic: 'Una copia' };
    await expect(admin.adoptPath({ ...adoption, commandId: submission.commandId })).rejects.toMatchObject({ status: 409 });
    const receipt = await admin.adoptPath(adoption);
    await expect(admin.publishPath({ ...submission, commandId: adoption.commandId })).rejects.toMatchObject({ status: 409 });
    expect(await admin.adoptPath(adoption)).toEqual(receipt);
  });
});

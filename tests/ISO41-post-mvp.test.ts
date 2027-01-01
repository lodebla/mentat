// ISO41, post-MVP reads and commands: code workspace, artifact library, study preferences and waiting practice. For each pair, account B
// sends the read and the command with the very input (commandId included) that account A then uses on A's project: B gets 404 before
// and after A's receipt, A's project keeps its state until A acts, and B's own project keeps B's own data.
// Real web, worker and database; the only stand-in is the model provider (a local endpoint).
import { it, expect } from 'vitest';
import type { CompletedReceipt, LibraryChange, TutorBlock } from '../packages/contract/src/index';
import { createDatabase } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { artifactAnswer } from './e2e/support/fixtb-study';
import { admit, teach } from './fixtures/adaptive';
import { doublePlan } from './fixtures/coding';
import { studyEnvironment } from './fixtures/study';

/** An ordinary learner created by the administrator, signed in with a session of its own and with the provider information read. */
async function secondLearner(admin: MentatClient, baseUrl: string): Promise<MentatClient> {
  const password = 'a-long-iso41-post-mvp-password';
  const account = await admin.createAccount({ email: 'iso41-post-mvp@example.test', password, birthYear: 1994 });
  const login = await fetch(`${baseUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: account.email, password }) });
  expect(login.status).toBe(200);
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0]!;
  const client = new MentatClient({ baseUrl, fetch: (input, init = {}) => { const headers = new Headers(init.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  return client;
}

it('letture e modifiche post-MVP usano la sessione, il turno e gli artefatti del progetto corretto', async () => {
  const study = await studyEnvironment();
  const db = createDatabase(study.environment.databaseUrl).pool;
  try {
    const a = study.client;
    const owner = await study.project('Aree di A');
    const pA = owner.projectId;
    const b = await secondLearner(a, study.environment.baseUrl!);
    const mine = await study.project('Geometria di B', { learner: b });
    const pB = mine.projectId;

    /**
     * One read and one command of the same contract, each always called with the same input on A's project. B is refused with 404 and
     * changes nothing; A's command then takes effect, and B's repetition after A's receipt is refused without touching B's project.
     */
    const isolated = async <T>(read: (client: MentatClient, projectId: string) => Promise<T>,
      command: (client: MentatClient, projectId: string) => Promise<CompletedReceipt>, own: () => Promise<unknown>) => {
      const before = await read(a, pA);
      const ownBefore = await own();
      await expect(read(b, pA)).rejects.toMatchObject({ status: 404 });
      await expect(command(b, pA)).rejects.toMatchObject({ status: 404 });
      expect(await read(a, pA)).toEqual(before);
      const receipt = await command(a, pA);
      expect(receipt).toMatchObject({ status: 'completed', projectId: pA });
      const after = await read(a, pA);
      await expect(command(b, pA)).rejects.toMatchObject({ status: 404 });
      await expect(read(b, pA)).rejects.toMatchObject({ status: 404 });
      expect(await read(a, pA)).toEqual(after);
      expect(await command(a, pA)).toEqual(receipt);
      expect(await read(a, pA)).toEqual(after);
      expect(await own()).toEqual(ownBefore);
      return { before, after };
    };

    const shown = await owner.send('Voglio provare in JavaScript.', artifactAnswer('Prova un raddoppio.', doublePlan));
    const reply = await mine.send('Anche io in JavaScript.', artifactAnswer('Raddoppia anche tu.', doublePlan));
    const codeOfA = { artifactId: shown.artifacts![0]!.artifactId, sessionId: owner.sessionId };
    const codeOfB = { artifactId: reply.artifacts![0]!.artifactId, sessionId: mine.sessionId };
    const zero = { files: doublePlan.files, entry: 'main.js', stage: 0, version: 0 };
    expect(await b.getCodeWorkspace(pB, codeOfB)).toEqual({ plan: doublePlan, workspace: zero });
    await expect(b.getCodeWorkspace(pB, codeOfA)).rejects.toMatchObject({ status: 404 });
    const draft = { entry: 'main.js', stage: 1, files: [{ path: 'main.js', content: 'module.exports = n => n * 2;' }] };
    const save = { ...codeOfA, commandId: newCommandId(), expectedVersion: 0, draft };
    const code = await isolated((client, projectId) => client.getCodeWorkspace(projectId, codeOfA),
      (client, projectId) => client.saveCodeWorkspace(projectId, save), () => b.getCodeWorkspace(pB, codeOfB));
    expect(code.before.workspace).toEqual(zero);
    expect(code.after.workspace).toEqual({ ...draft, version: 1 });

    // Artifact library: the library is private to the account, so A's saved block never appears in B's.
    const steps = { type: 'steps', steps: [{ text: 'ISO41-A: il primario riceve la scrittura.' }, { text: 'La replica applica il log.' }] };
    const block = (await owner.send('Spiegami a passi.', artifactAnswer('Seguiamo i passi.', steps))).artifacts![0]! as TutorBlock;
    const change = { commandId: newCommandId(), change: { type: 'save', artifactId: block.artifactId, artifactVersion: block.artifactVersion!, title: 'Passi di A',
      language: 'it', confirmed: true, targetId: 'a1', targetRevision: '1' } as LibraryChange };
    const library = await isolated((client, projectId) => client.getArtifactLibrary(projectId),
      (client, projectId) => client.changeArtifactLibrary(projectId, change), () => b.getArtifactLibrary(pB));
    expect(library.before.entries.some((item) => item.title === 'Passi di A')).toBe(false);
    expect(library.after.entries.find((item) => item.title === 'Passi di A')).toMatchObject({ type: 'steps', ownerProjectId: pA, savedByMe: true });
    expect((await b.getArtifactLibrary(pB)).entries.some((item) => item.title === 'Passi di A' || item.ownerProjectId === pA)).toBe(false);

    // Study preferences: the version and the minutes of A's project, never those of B's.
    const coach = await a.getStudyCoach(pA);
    const minutes = coach.preferences.minutes === 5 ? 15 : 5;
    const setCoach = { commandId: newCommandId(), change: { type: 'preferences', expectedVersion: coach.version, preferences: { ...coach.preferences, minutes } } } as const;
    const preferences = await isolated((client, projectId) => client.getStudyCoach(projectId),
      (client, projectId) => client.setStudyCoach(projectId, setCoach), () => b.getStudyCoach(pB));
    expect(preferences.after).toMatchObject({ version: coach.version + 1, preferences: { minutes } });

    // Waiting practice, on a turn of A held open: only A's session and turn open a question.
    await owner.send('Partiamo dal quadrato.', teach('Calcola l’area contando i quadratini.'));
    await admit(db, pA, 'a1', 'reserve');
    await admit(db, pA, 'a2', 'reserve');
    await admit(db, pA, 'a1');
    await admit(db, pA, 'a2', 'binary');
    const release = Promise.withResolvers<void>();
    const turn = owner.send('Mostrami un esempio.', { ...teach('Ecco l’esempio.'), hold: release.promise });
    try {
      await expect.poll(() => a.getWaitingPractice(pA, { sessionId: owner.sessionId })).toEqual({ state: 'idle', available: true });
      const turnOfA = { sessionId: owner.sessionId, turnId: (await a.getProject(pA)).conversation!.turnId! };
      expect(await b.getWaitingPractice(pB, { sessionId: mine.sessionId })).toEqual({ state: 'idle', available: false });
      await expect(b.getWaitingPractice(pB, turnOfA)).rejects.toMatchObject({ status: 404 });
      const open = { ...turnOfA, commandId: newCommandId(), action: 'open' as const };
      const practice = await isolated((client, projectId) => client.getWaitingPractice(projectId, turnOfA),
        (client, projectId) => client.waitingPractice(projectId, open), () => b.getWaitingPractice(pB, { sessionId: mine.sessionId }));
      expect(practice.before).toMatchObject({ state: 'idle' });
      expect(practice.after).toMatchObject({ state: 'question', turnId: turnOfA.turnId });
    } finally {
      release.resolve();
      await turn;
    }
  } finally {
    await db.end();
    await study.close();
  }
}, 240_000);

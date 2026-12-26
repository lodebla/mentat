'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { PATH_TEXT_LIMIT, publicPathUrl } from '@mentat/contract';
import type {
  ArtifactLibraryView, Notebook, PathCard, PathCopy, PathMaterials, PathPreview, PathSelection, PathTemplate, ProjectSnapshot, ProjectSummary,
} from '@mentat/contract';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';
import styles from './path-editor.module.css';

const LIMITS = { title: 100, byline: 80, summary: 1200, guide: 40000, linkTitle: 160, url: 2048, reason: 500, prompt: 2000, explanation: 4000, items: 12, picks: 8 } as const;
const LANGUAGE = /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8}){0,3}$/;
const TEXT_TYPES = new Set(['steps', 'compare', 'predict']);
const TYPE_LABEL: Record<string, string> = { steps: 'Passaggi', compare: 'Confronto', predict: 'Previsione' };

type LinkDraft = { key: number; title: string; url: string; reason: string };
type ExerciseDraft = { key: number; conceptId: string; prompt: string; explanation: string };
type Draft = {
  title: string; byline: string; summary: string; language: string; guide: string;
  links: LinkDraft[]; exercises: ExerciseDraft[]; sources: string[]; artifacts: string[];
};
type Loaded = { snapshot: ProjectSnapshot; notebook: Notebook; library: ArtifactLibraryView };
type Previewed = { key: string; selection: PathSelection; value: PathPreview };

const EMPTY: Draft = { title: '', byline: '', summary: '', language: 'it', guide: '', links: [], exercises: [], sources: [], artifacts: [] };
const sourceKey = (source: { sourceId: string; version: number }) => `${source.sourceId}@${source.version}`;
const artifactKey = (artifact: { id: string; fingerprint: string }) => `${artifact.id}@${artifact.fingerprint}`;
const blank = (value: string) => value.trim() === '';

/** A plain https address without credentials, or the reason it is not one. */
function httpsProblem(raw: string): string {
  return publicPathUrl(raw) ? '' : 'deve essere pubblico, HTTPS, senza credenziali, chiavi o token';
}
const safeHref = (raw: string) => publicPathUrl(raw) ?? undefined;

function ineligible(snapshot: ProjectSnapshot): string {
  if (snapshot.archivedAt) return 'Il progetto è archiviato.';
  if (snapshot.learnMentat) return 'Il progetto «Impara Mentat» non si può pubblicare.';
  if (snapshot.status !== 'ready') return 'Il progetto non è ancora pronto.';
  if (snapshot.repositorySource || snapshot.repositoryImport) {
    return 'Questo percorso è legato a un repository: il codice e i riferimenti al repository non sono portabili, quindi non si può pubblicare.';
  }
  const roadmap = snapshot.roadmap;
  if (!roadmap || roadmap.status !== 'approved' || !roadmap.proposal || roadmap.version < 1) return 'Il percorso del progetto non è ancora approvato.';
  return '';
}

const eligibleSources = (loaded: Loaded) => loaded.notebook.sources.filter(source => !['appunti', 'link'].includes(source.format));
const eligibleArtifacts = (loaded: Loaded) => loaded.library.entries.filter(entry => entry.ownerProjectId === loaded.snapshot.projectId
  && entry.available && TEXT_TYPES.has(entry.type) && !entry.labOffline);
const conceptsOf = (loaded: Loaded) => loaded.snapshot.roadmap?.proposal?.concepts ?? [];

function buildSelection(loaded: Loaded, draft: Draft): PathSelection {
  const picked = new Set(draft.sources);
  const chosen = new Set(draft.artifacts);
  return {
    projectId: loaded.snapshot.projectId,
    roadmapVersion: loaded.snapshot.roadmap?.version ?? 0,
    title: draft.title.trim(), byline: draft.byline.trim(), summary: draft.summary.trim(), language: draft.language.trim(),
    guide: blank(draft.guide) ? '' : draft.guide,
    links: draft.links.map((link) => ({ title: link.title.trim(), url: link.url.trim(), reason: link.reason.trim() })),
    exercises: draft.exercises.map((exercise) => ({ conceptId: exercise.conceptId, prompt: exercise.prompt.trim(), explanation: exercise.explanation.trim() })),
    sources: eligibleSources(loaded).filter((source) => picked.has(sourceKey(source))).map(({ sourceId, version }) => ({ sourceId, version })),
    artifacts: eligibleArtifacts(loaded).filter((entry) => chosen.has(artifactKey(entry))).map(({ id, fingerprint }) => ({ id, fingerprint })),
  };
}

function problemsOf(loaded: Loaded | undefined, draft: Draft): string[] {
  if (!loaded) return ['Scegli un progetto pronto con il percorso approvato.'];
  const problems: string[] = [];
  const reason = ineligible(loaded.snapshot);
  if (reason) problems.push(reason);
  if (blank(draft.title)) problems.push('Manca il titolo.');
  if (blank(draft.byline)) problems.push('Manca la firma pubblica.');
  else if (draft.byline.includes('@')) problems.push('La firma pubblica non può essere un indirizzo email.');
  if (blank(draft.summary)) problems.push('Manca la presentazione.');
  if (!LANGUAGE.test(draft.language.trim())) problems.push('La lingua deve essere un codice come «it» o «en-GB».');
  if (draft.guide.length > LIMITS.guide) problems.push(`La guida supera ${LIMITS.guide.toLocaleString('it-IT')} caratteri.`);
  draft.links.forEach((link, index) => {
    const n = index + 1;
    if (blank(link.title) || blank(link.url) || blank(link.reason)) problems.push(`Risorsa ${n}: titolo, indirizzo e motivo sono obbligatori.`);
    else { const wrong = httpsProblem(link.url); if (wrong) problems.push(`Risorsa ${n}: l’indirizzo ${wrong}.`); }
  });
  const concepts = new Set(conceptsOf(loaded).map((concept) => concept.id));
  draft.exercises.forEach((exercise, index) => {
    if (!concepts.has(exercise.conceptId) || blank(exercise.prompt) || blank(exercise.explanation)) {
      problems.push(`Esercitazione ${index + 1}: servono concetto, domanda e soluzione con commento.`);
    }
  });
  if (draft.sources.length > LIMITS.picks) problems.push(`Al massimo ${LIMITS.picks} materiali del Notebook.`);
  if (draft.artifacts.length > LIMITS.picks) problems.push(`Al massimo ${LIMITS.picks} artefatti.`);
  return problems;
}

function failure(error: unknown, action: string): string {
  if (error instanceof MentatApiError) {
    if (error.status === 401) return 'La sessione è scaduta: accedi di nuovo e riprova.';
    if (error.status === 403) return 'Non hai il permesso di pubblicare da questo progetto.';
    if (error.status === 404) return 'Il progetto o un materiale scelto non esiste più. Ho ricaricato i dati: controlla la selezione.';
    if (error.status === 409) return 'Il progetto, i materiali o un invio precedente sono cambiati. Ho ricaricato i dati: controlla la selezione e rigenera l’anteprima.';
    if (error.status === 413) return 'La selezione supera 1,5 MiB. Togli qualche materiale o accorcia la guida.';
    if (error.code === 'path_material_refused') return error.message;
    if (error.status === 429) return 'Troppe richieste ravvicinate. Attendi qualche istante e riprova.';
    if (error.status < 500) return `Il server non accetta questa selezione per ${action}. Controlla i campi e riprova.`;
  }
  return `Non riesco a completare ${action}. Controlla la connessione e riprova.`;
}
const stale = (error: unknown) => error instanceof MentatApiError && (error.status === 404 || error.status === 409);
/** A failure after which the server may still have applied the command: the retry keeps its commandId. */
const unknownOutcome = (error: unknown) => !(error instanceof MentatApiError) || error.status >= 500 || error.status === 408;

function Field({ label, hint, value, max, children }: { label: string; hint?: string; value?: string; max?: number; children: ReactNode }) {
  return <label className={styles.field}>
    <span className={styles.label}>{label}{max !== undefined && <small className={styles.counter} aria-hidden="true">{(value ?? '').length.toLocaleString('it-IT')}/{max.toLocaleString('it-IT')}</small>}</span>
    {children}
    {hint && <small className={styles.hint}>{hint}</small>}
  </label>;
}

export function PathEditor({ client, copies, onSubmitted, onCancel }: {
  client: MentatClient; copies: readonly PathCopy[]; onSubmitted: (card: PathCard) => void; onCancel: () => void;
}) {
  const [projects, setProjects] = useState<readonly ProjectSummary[]>();
  const adopted = useMemo(() => new Set(copies.map(copy => copy.projectId)), [copies]);
  const [projectId, setProjectId] = useState('');
  const [loaded, setLoaded] = useState<Loaded>();
  const [blocked, setBlocked] = useState('');
  const [loading, setLoading] = useState(false);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [previewed, setPreviewed] = useState<Previewed>();
  const [step, setStep] = useState<'edit' | 'review'>('edit');
  const [confirm, setConfirm] = useState({ digest: '', rights: false, copies: false });
  const [busy, setBusy] = useState<'' | 'preview' | 'publish'>('');
  const [message, setMessage] = useState('');
  const [leaving, setLeaving] = useState(false);
  const mounted = useRef(true);
  const loadSeq = useRef(0);
  const busyRef = useRef(false);
  const latestKey = useRef('');
  const pending = useRef<{ key: string; commandId: string } | undefined>(undefined);
  const nextKey = useRef(1);
  const editHeading = useRef<HTMLHeadingElement>(null);
  const reviewHeading = useRef<HTMLHeadingElement>(null);

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    client.listProjects().then((list) => { if (mounted.current) setProjects(list.filter((project) => project.status === 'ready' && !project.archivedAt)); },
      (error: unknown) => { if (mounted.current) { setProjects([]); setMessage(failure(error, 'la lettura dei progetti')); } });
  }, [client]);

  const selection = useMemo(() => (loaded ? buildSelection(loaded, draft) : undefined), [loaded, draft]);
  const selectionKey = selection ? JSON.stringify(selection) : '';
  latestKey.current = selectionKey;
  const problems = problemsOf(loaded, draft);
  const current = previewed && previewed.key === selectionKey ? previewed : undefined;
  const reviewing = step === 'review' && current !== undefined;
  const confirmed = current !== undefined && confirm.digest === current.value.digest && confirm.rights && confirm.copies;
  const dirty = projectId !== '' || draft !== EMPTY;
  const firstRender = useRef(true);

  useEffect(() => {
    if (firstRender.current) { firstRender.current = false; return; }
    (reviewing ? reviewHeading : editHeading).current?.focus();
  }, [reviewing]);

  /** Reads the project; on a refresh keeps the draft and drops the picks that no longer exist. */
  async function load(id: string, refresh: boolean) {
    const seq = ++loadSeq.current;
    setLoading(true); setBlocked('');
    if (!refresh) setLoaded(undefined);
    try {
      const snapshot = await client.getProject(id);
      if (seq !== loadSeq.current || !mounted.current) return;
      const reason = ineligible(snapshot);
      if (reason) { setLoaded(undefined); setBlocked(reason); return; }
      const [notebook, library] = await Promise.all([client.getNotebook(id), client.getArtifactLibrary(id)]);
      if (seq !== loadSeq.current || !mounted.current) return;
      const next = { snapshot, notebook, library };
      const sources = new Set(eligibleSources(next).map(sourceKey));
      const artifacts = new Set(eligibleArtifacts(next).map(artifactKey));
      const concepts = new Set(conceptsOf(next).map((concept) => concept.id));
      setLoaded(next);
      setDraft((before) => ({
        ...before,
        title: refresh || !blank(before.title) ? before.title : snapshot.topic.slice(0, LIMITS.title),
        sources: before.sources.filter((key) => sources.has(key)),
        artifacts: before.artifacts.filter((key) => artifacts.has(key)),
        exercises: before.exercises.map((exercise) => (concepts.has(exercise.conceptId) ? exercise : { ...exercise, conceptId: '' })),
      }));
    } catch (error) {
      if (seq !== loadSeq.current || !mounted.current) return;
      if (!refresh) setLoaded(undefined);
      setBlocked(failure(error, 'la lettura del progetto'));
    } finally {
      if (seq === loadSeq.current && mounted.current) setLoading(false);
    }
  }

  function chooseProject(id: string) {
    if (busyRef.current) return;
    setProjectId(id); setMessage(''); setStep('edit');
    setDraft((before) => ({ ...before, title: '', sources: [], artifacts: [], exercises: before.exercises.map((exercise) => ({ ...exercise, conceptId: '' })) }));
    if (id) void load(id, false);
    else { loadSeq.current += 1; setLoaded(undefined); setBlocked(''); setLoading(false); }
  }

  const edit = (change: Partial<Draft>) => { setDraft((before) => ({ ...before, ...change })); setMessage(''); };
  const toggle = (list: 'sources' | 'artifacts', key: string, on: boolean) => {
    setDraft((before) => ({ ...before, [list]: on ? [...before[list], key] : before[list].filter((value) => value !== key) }));
    setMessage('');
  };
  const editLink = (key: number, change: Partial<LinkDraft>) => edit({ links: draft.links.map((link) => (link.key === key ? { ...link, ...change } : link)) });
  const editExercise = (key: number, change: Partial<ExerciseDraft>) => edit({ exercises: draft.exercises.map((exercise) => (exercise.key === key ? { ...exercise, ...change } : exercise)) });

  async function requestPreview() {
    if (busyRef.current || !selection || problems.length) return;
    busyRef.current = true; setBusy('preview'); setMessage('');
    const key = selectionKey;
    const sent = selection;
    try {
      const value = await client.previewPath(sent);
      if (!mounted.current) return;
      setPreviewed({ key, selection: sent, value });
      setConfirm({ digest: value.digest, rights: false, copies: false });
      if (latestKey.current === key) setStep('review');
      else setMessage('La bozza è cambiata durante l’anteprima: generala di nuovo.');
    } catch (error) {
      if (!mounted.current) return;
      setMessage(failure(error, 'l’anteprima'));
      if (stale(error) && projectId) void load(projectId, true);
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy('');
    }
  }

  async function publish() {
    if (busyRef.current || !current || !confirmed) return;
    busyRef.current = true; setBusy('publish'); setMessage('');
    const { selection: exact, value } = current;
    const key = `${current.key}\n${value.digest}`;
    if (pending.current?.key !== key) pending.current = { key, commandId: newCommandId() };
    try {
      const card = await client.publishPath({ commandId: pending.current.commandId, selection: exact, digest: value.digest, rightsConfirmed: true, allowPersonalCopies: true });
      pending.current = undefined;
      if (mounted.current) onSubmitted(card);
    } catch (error) {
      if (!unknownOutcome(error)) pending.current = undefined;
      if (!mounted.current) return;
      if (unknownOutcome(error)) setMessage('Non so se l’invio è arrivato. Riprova: la stessa fotografia non verrà inviata due volte.');
      else setMessage(failure(error, 'l’invio'));
      if (stale(error)) { setPreviewed(undefined); setStep('edit'); if (projectId) void load(projectId, true); }
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy('');
    }
  }

  const concepts = loaded ? conceptsOf(loaded) : [];
  const sources = loaded ? eligibleSources(loaded) : [];
  const artifacts = loaded ? eligibleArtifacts(loaded) : [];

  const exit = <div className={styles.actions}>
    {leaving
      ? <p role="alert" className={styles.leave}>Uscire senza inviare? La bozza andrà persa.
        <button data-testid="path-exit" type="button" className="danger" onClick={onCancel}>Esci</button>
        <button data-testid="path-continue" type="button" onClick={() => setLeaving(false)}>Continua a modificare</button></p>
      : <button data-testid="path-cancel" type="button" className="ghost" disabled={busy === 'publish'} onClick={() => (dirty ? setLeaving(true) : onCancel())}>Annulla</button>}
  </div>;

  if (step === 'review' && current) {
    const { template } = current.value;
    return <section className={styles.editor} aria-labelledby="path-review-title">
      <header className={styles.header}>
        <h2 id="path-review-title" ref={reviewHeading} tabIndex={-1}>Controlla l’anteprima</h2>
        <p className={styles.lede}>Controlla anche obiettivi e testi: elimina i dati privati prima di condividere. Per cambiare qualcosa, torna alla bozza.</p>
      </header>
      <div>
        <h3 lang={template.language}>{template.title}</h3>
        <p className={styles.meta}>di {template.byline} · lingua: {template.language}</p>
      </div>
      <PathContent template={template} inspect />
      <form className={styles.confirm} onSubmit={(event) => { event.preventDefault(); void publish(); }}>
        <fieldset disabled={busy !== ''}>
          <legend>Prima di inviare</legend>
          <label><input data-testid="path-rights" type="checkbox" checked={confirm.digest === current.value.digest && confirm.rights}
            onChange={(event) => setConfirm({ ...confirm, digest: current.value.digest, rights: event.target.checked })} />
            Ho i diritti per condividere ogni materiale incluso.</label>
          <label><input data-testid="path-allow-copies" type="checkbox" checked={confirm.digest === current.value.digest && confirm.copies}
            onChange={(event) => setConfirm({ ...confirm, digest: current.value.digest, copies: event.target.checked })} />
            Concedo a chi adotta il percorso di farne una copia personale e indipendente.</label>
          <p className={styles.hint}>Un amministratore dell’istanza deve approvare l’invio prima che compaia nel catalogo. Se in futuro ritiri il percorso, le copie già consegnate restano a chi le ha adottate.</p>
        </fieldset>
        {message && <p role="alert" className={styles.alert}>{message}</p>}
        <div className={styles.actions}>
          <button data-testid="path-submit" type="submit" disabled={!confirmed || busy !== ''}>{busy === 'publish' ? 'Invio…' : 'Invia per l’approvazione'}</button>
          <button data-testid="path-edit" type="button" disabled={busy !== ''} onClick={() => setStep('edit')}>Torna alla bozza</button>
        </div>
      </form>
      {exit}
    </section>;
  }

  return <section className={styles.editor} aria-labelledby="path-editor-title" aria-busy={loading || busy !== ''}>
    <header className={styles.header}>
      <h2 id="path-editor-title" ref={editHeading} tabIndex={-1}>Proponi un percorso</h2>
      <p className={styles.lede}>Condividi la struttura del tuo percorso con le altre persone di questa istanza. Note, evidenziazioni, Appunti, risposte, chat e valutazioni restano tuoi.</p>
    </header>
    <form className={styles.form} noValidate onSubmit={(event) => { event.preventDefault(); void requestPreview(); }}>
      <fieldset disabled={busy !== ''}>
        <legend>Progetto</legend>
        <Field label="Progetto di partenza" hint="Scegli un tuo progetto con la roadmap approvata. Non puoi ripubblicare una copia adottata.">
          <select data-testid="path-project" value={projectId} onChange={(event) => chooseProject(event.target.value)} disabled={!projects}>
            <option value="">{projects ? (projects.length ? 'Scegli un progetto' : 'Nessun progetto pronto') : 'Caricamento…'}</option>
            {projects?.map(project => <option key={project.projectId} value={project.projectId} disabled={adopted.has(project.projectId)}>
              {project.topic}{adopted.has(project.projectId) ? ' · copia adottata' : ''}
            </option>)}
          </select>
        </Field>
        <p role="status" className={styles.hint}>{loading ? 'Lettura del progetto…' : ''}</p>
        {blocked && <p role="alert" className={styles.alert}>{blocked}{projectId && <> <button data-testid="path-retry" type="button" className="small" onClick={() => void load(projectId, true)}>Ricarica</button></>}</p>}
      </fieldset>

      {loaded && <>
        <fieldset disabled={busy !== ''}>
          <legend>Presentazione</legend>
          <Field label="Titolo" value={draft.title} max={LIMITS.title}>
            <input data-testid="path-title" value={draft.title} maxLength={LIMITS.title} required onChange={(event) => edit({ title: event.target.value })} />
          </Field>
          <Field label="Firma pubblica" value={draft.byline} max={LIMITS.byline} hint="Un nome scelto da te: non usare email o nome dell’account.">
            <input data-testid="path-byline" value={draft.byline} maxLength={LIMITS.byline} required autoComplete="off" onChange={(event) => edit({ byline: event.target.value })} />
          </Field>
          <Field label="Presentazione" value={draft.summary} max={LIMITS.summary}>
            <textarea data-testid="path-summary" value={draft.summary} maxLength={LIMITS.summary} required onChange={(event) => edit({ summary: event.target.value })} />
          </Field>
          <Field label="Lingua" hint="Codice della lingua, per esempio «it».">
            <input data-testid="path-language" value={draft.language} maxLength={30} className={styles.short} required onChange={(event) => edit({ language: event.target.value })} />
          </Field>
        </fieldset>

        <fieldset disabled={busy !== ''}>
          <legend>Guida di partenza (facoltativa)</legend>
          <Field label="Testo della guida" value={draft.guide} max={LIMITS.guide} hint="Un testo nuovo per chi inizia: non viene copiato nulla dal tuo Notebook.">
            <textarea data-testid="path-guide" value={draft.guide} maxLength={LIMITS.guide} onChange={(event) => edit({ guide: event.target.value })} />
          </Field>
        </fieldset>

        <fieldset disabled={busy !== ''}>
          <legend>Materiali del Notebook ({draft.sources.length}/{LIMITS.picks})</legend>
          <p className={styles.hint}>Fino a {PATH_TEXT_LIMIT.toLocaleString('it-IT')} caratteri per fonte. Passa solo il testo estratto, senza file originale o immagini.</p>
          {sources.length === 0 ? <p className={styles.empty}>Nessun materiale selezionabile in questo progetto.</p>
            : <ul className={styles.choices}>{sources.map((source) => {
              const key = sourceKey(source);
              const on = draft.sources.includes(key);
              return <li key={key}><label><input data-testid={`path-source-${source.sourceId}`} type="checkbox" checked={on} disabled={!on && draft.sources.length >= LIMITS.picks}
                onChange={(event) => toggle('sources', key, event.target.checked)} />
                {source.title} <small className={styles.meta}>{source.format} · versione {source.version}</small></label></li>;
            })}</ul>}
        </fieldset>

        <fieldset disabled={busy !== ''}>
          <legend>Artefatti della tua libreria ({draft.artifacts.length}/{LIMITS.picks})</legend>
          <p className={styles.hint}>Solo passi, confronti e previsioni testuali. Se la scheda contiene elementi visivi non puoi condividerla in un percorso.</p>
          {artifacts.length === 0 ? <p className={styles.empty}>Nessun artefatto testuale disponibile nella libreria.</p>
            : <ul className={styles.choices}>{artifacts.map((entry) => {
              const key = artifactKey(entry);
              const on = draft.artifacts.includes(key);
              return <li key={key}><label><input data-testid={`path-artifact-${entry.id}`} type="checkbox" checked={on} disabled={!on && draft.artifacts.length >= LIMITS.picks}
                onChange={(event) => toggle('artifacts', key, event.target.checked)} />
                {entry.title} <small className={styles.meta}>{TYPE_LABEL[entry.type] ?? entry.type} · {entry.concept} · {entry.ownerProjectTitle}</small></label></li>;
            })}</ul>}
        </fieldset>

        <fieldset disabled={busy !== ''}>
          <legend>Risorse esterne ({draft.links.length}/{LIMITS.items})</legend>
          <p className={styles.hint}>Solo indirizzi https senza credenziali. Mentat non scarica né controlla le pagine.</p>
          {draft.links.length > 0 && <ol className={styles.items}>{draft.links.map((link, index) => <li key={link.key}>
            <Field label={`Titolo della risorsa ${index + 1}`} value={link.title} max={LIMITS.linkTitle}>
              <input data-testid={`path-link-title-${link.key}`} value={link.title} maxLength={LIMITS.linkTitle} onChange={(event) => editLink(link.key, { title: event.target.value })} />
            </Field>
            <Field label="Indirizzo" value={link.url} max={LIMITS.url}>
              <input data-testid={`path-link-url-${link.key}`} type="url" inputMode="url" value={link.url} maxLength={LIMITS.url} placeholder="https://" onChange={(event) => editLink(link.key, { url: event.target.value })} />
            </Field>
            <Field label="Perché è utile" value={link.reason} max={LIMITS.reason}>
              <input data-testid={`path-link-reason-${link.key}`} value={link.reason} maxLength={LIMITS.reason} onChange={(event) => editLink(link.key, { reason: event.target.value })} />
            </Field>
            <button data-testid={`path-link-remove-${link.key}`} type="button" className="ghost small" onClick={() => edit({ links: draft.links.filter((item) => item.key !== link.key) })}>Rimuovi la risorsa {index + 1}</button>
          </li>)}</ol>}
          <button data-testid="path-link-add" type="button" className="small" disabled={draft.links.length >= LIMITS.items}
            onClick={() => edit({ links: [...draft.links, { key: nextKey.current++, title: '', url: '', reason: '' }] })}>Aggiungi una risorsa</button>
        </fieldset>

        <fieldset disabled={busy !== ''}>
          <legend>Esercitazioni di auto-verifica ({draft.exercises.length}/{LIMITS.items})</legend>
          <p className={styles.hint}>Scritte da te, legate a un concetto. Chi le usa vede la soluzione quando vuole: non danno punteggio né crediti.</p>
          {draft.exercises.length > 0 && <ol className={styles.items}>{draft.exercises.map((exercise, index) => <li key={exercise.key}>
            <Field label={`Concetto dell’esercitazione ${index + 1}`}>
              <select data-testid={`path-exercise-concept-${exercise.key}`} value={exercise.conceptId} onChange={(event) => editExercise(exercise.key, { conceptId: event.target.value })}>
                <option value="">Scegli un concetto</option>
                {concepts.map((concept) => <option key={concept.id} value={concept.id}>{concept.title}</option>)}
              </select>
            </Field>
            <Field label="Domanda" value={exercise.prompt} max={LIMITS.prompt}>
              <textarea data-testid={`path-exercise-prompt-${exercise.key}`} value={exercise.prompt} maxLength={LIMITS.prompt} onChange={(event) => editExercise(exercise.key, { prompt: event.target.value })} />
            </Field>
            <Field label="Soluzione e commento" value={exercise.explanation} max={LIMITS.explanation}>
              <textarea data-testid={`path-exercise-explanation-${exercise.key}`} value={exercise.explanation} maxLength={LIMITS.explanation} onChange={(event) => editExercise(exercise.key, { explanation: event.target.value })} />
            </Field>
            <button data-testid={`path-exercise-remove-${exercise.key}`} type="button" className="ghost small" onClick={() => edit({ exercises: draft.exercises.filter((item) => item.key !== exercise.key) })}>Rimuovi l’esercitazione {index + 1}</button>
          </li>)}</ol>}
          <button data-testid="path-exercise-add" type="button" className="small" disabled={draft.exercises.length >= LIMITS.items || concepts.length === 0}
            onClick={() => edit({ exercises: [...draft.exercises, { key: nextKey.current++, conceptId: '', prompt: '', explanation: '' }] })}>Aggiungi un’esercitazione</button>
        </fieldset>
      </>}

      {loaded && problems.length > 0 && <div className={styles.problems}>
        <p>Per continuare:</p>
        <ul>{problems.map((problem) => <li key={problem}>{problem}</li>)}</ul>
      </div>}
      {message && <p role="alert" className={styles.alert}>{message}</p>}
      <div className={styles.actions}>
        <button data-testid="path-preview" type="submit" disabled={!loaded || problems.length > 0 || busy !== ''}>{busy === 'preview' ? 'Preparazione…' : 'Prepara l’anteprima'}</button>
        {current && <button data-testid="path-review" type="button" disabled={busy !== ''} onClick={() => setStep('review')}>Riapri l’anteprima</button>}
      </div>
    </form>
    {exit}
  </section>;
}

type Block = PathTemplate['artifacts'][number]['block'];

function BlockText({ block, open, position }: { block: Block; open: boolean; position: number }) {
  if (block.type === 'steps') return <ol className={styles.steps}>{block.steps.map((step, index) => <li key={index}>{step}</li>)}</ol>;
  if (block.type === 'compare') {
    return <div className={styles.scroll}><table>
      <thead><tr><td />{block.alternatives.map((alternative, index) => <th key={index} scope="col">{alternative}</th>)}</tr></thead>
      <tbody>{block.criteria.map((criterion, row) => <tr key={row}><th scope="row">{criterion}</th>
        {block.alternatives.map((_, column) => <td key={column}>{block.cells[row]?.[column] ?? ''}</td>)}</tr>)}</tbody>
    </table></div>;
  }
  return <>
    <p className={styles.text}>{block.question}</p>
    <ul>{block.options.map((option, index) => <li key={index}>{option}</li>)}</ul>
    <details open={open}><summary data-testid={`path-reveal-${position}`}>Risposta</summary><p className={styles.text}>{block.reveal}</p></details>
  </>;
}

function LinkList({ links }: { links: PathTemplate['links'] }) {
  return <ul className={styles.list}>{links.map((link, index) => {
    const href = safeHref(link.url);
    return <li key={index}>
      {href ? <a data-testid={`path-url-${index}`} href={href} target="_blank" rel="noreferrer">{link.title}</a> : <span>{link.title}</span>}
      <p className={`${styles.meta} ${styles.text}`} dir="ltr">{href ?? 'Indirizzo non sicuro: non viene aperto'}</p>
      <p className={styles.text}>{link.reason}</p>
    </li>;
  })}</ul>;
}

/** The exact text of a release; `inspect` shows every answer and reveal already open, for the author and the administrator. */
export function PathContent({ template, inspect = false }: { template: PathTemplate; inspect?: boolean }) {
  const titles = new Map(template.roadmap.concepts.map((concept) => [concept.id, concept.title]));
  return <div className={styles.content}>
    <p className={styles.text}>{template.summary}</p>
    <section aria-label="Obiettivo">
      <h4>Obiettivo</h4>
      <dl><dt>Che cosa saprai</dt><dd className={styles.text}>{template.goal.expectedKnowledge}</dd>
        <dt>Che cosa saprai fare</dt><dd className={styles.text}>{template.goal.expectedCapabilities}</dd></dl>
    </section>
    <section aria-label="Concetti">
      <h4>Concetti</h4>
      <ol className={styles.list}>{template.roadmap.concepts.map((concept) => <li key={concept.id}>
        <strong>{concept.title}</strong> <small className={styles.meta}>circa {Math.round(concept.estimatedMinutes)} min
          {concept.prerequisiteIds.length > 0 && ` · dopo: ${concept.prerequisiteIds.map((id) => titles.get(id) ?? id).join(', ')}`}</small>
        <ul>{template.roadmap.targets.filter((target) => target.conceptId === concept.id).map((target) => <li key={target.id} className={styles.text}>
          {target.statement} <small className={styles.meta}>livello {target.requiredLevel}</small></li>)}</ul>
      </li>)}</ol>
    </section>
    <section aria-label="Prestazioni attese">
      <h4>Prestazioni attese</h4>
      <ol className={styles.list}>{template.roadmap.performances.map((performance) => <li key={performance.id}>
        <p className={styles.text}>{performance.description}</p>
        <p className={styles.meta}>Concetti collegati: {performance.conceptIds.map(id => titles.get(id)).join(', ')}</p>
      </li>)}</ol>
    </section>
    {template.guide.trim() && <section aria-label="Guida di partenza"><h4>Guida di partenza</h4><p className={styles.text}>{template.guide}</p></section>}
    {template.sources.length > 0 && <section aria-label="Materiali">
      <h4>Materiali</h4>
      <ul className={styles.list}>{template.sources.map((source, index) => <li key={index}>
        <details><summary data-testid={`path-expand-${index}`}>{source.title} <small className={styles.meta}>{source.format} · {source.text.length.toLocaleString('it-IT')} caratteri</small></summary>
          <p className={`${styles.text} ${styles.source}`}>{source.text}</p></details>
      </li>)}</ul>
    </section>}
    {template.artifacts.length > 0 && <section aria-label="Artefatti">
      <h4>Artefatti</h4>
      <ul className={styles.list}>{template.artifacts.map((artifact, index) => <li key={index}>
        <strong>{artifact.title}</strong><p className={styles.text}>{artifact.summary}</p><BlockText position={index} block={artifact.block} open={inspect} />
      </li>)}</ul>
    </section>}
    {template.links.length > 0 && <section aria-label="Risorse esterne"><h4>Risorse esterne</h4><LinkList links={template.links} /></section>}
    {template.exercises.length > 0 && <section aria-label="Esercitazioni">
      <h4>Esercitazioni di auto-verifica</h4>
      <ol className={styles.list}>{template.exercises.map((exercise, index) => <li key={index}>
        <small className={styles.meta}>{titles.get(exercise.conceptId) ?? exercise.conceptId}</small>
        <p className={styles.text}>{exercise.prompt}</p>
        <details open={inspect}><summary data-testid={`path-answer-${index}`}>Soluzione e commento</summary><p className={styles.text}>{exercise.explanation}</p></details>
      </li>)}</ol>
    </section>}
  </div>;
}

function PredictPractice({ block, name }: { block: Extract<Block, { type: 'predict' }>; name: string }) {
  const [choice, setChoice] = useState<number>();
  const [shown, setShown] = useState(false);
  return <fieldset className={styles.practice}>
    <legend>{block.question}</legend>
    {block.options.map((option, index) => <label key={index}><input data-testid={`${name}-option-${index}`} type="radio" name={name} checked={choice === index} onChange={() => setChoice(index)} />{option}</label>)}
    {shown ? <p className={styles.text}>{block.reveal}</p>
      : <button data-testid={`${name}-reveal`} type="button" className="small" onClick={() => setShown(true)}>{choice === undefined ? 'Mostra la risposta' : 'Confronta con la risposta'}</button>}
  </fieldset>;
}

/** The materials of a personal copy: nothing is saved or scored. */
export function PathAssets({ materials }: { materials: PathMaterials }) {
  return <div className={styles.content}>
    {materials.artifacts.length > 0 && <section aria-label="Artefatti">
      <h4>Artefatti</h4>
      <ul className={styles.list}>{materials.artifacts.map((artifact, index) => <li key={index}>
        <strong>{artifact.title}</strong><p className={styles.text}>{artifact.summary}</p>
        {artifact.block.type === 'predict' ? <PredictPractice block={artifact.block} name={`path-predict-${index}`} /> : <BlockText position={index} block={artifact.block} open={false} />}
      </li>)}</ul>
    </section>}
    {materials.links.length > 0 && <section aria-label="Risorse esterne"><h4>Risorse esterne</h4><LinkList links={materials.links} /></section>}
    {materials.exercises.length > 0 && <section aria-label="Esercitazioni">
      <h4>Esercitazioni di auto-verifica</h4>
      <p className={styles.hint}>Per allenarti da solo: le risposte non vengono salvate né valutate.</p>
      <ol className={styles.list}>{materials.exercises.map((exercise, index) => <li key={index}>
        <p className={styles.text}>{exercise.prompt}</p>
        <details><summary data-testid={`path-solution-${index}`}>Soluzione e commento</summary><p className={styles.text}>{exercise.explanation}</p></details>
      </li>)}</ol>
    </section>}
    {materials.artifacts.length + materials.links.length + materials.exercises.length === 0 && <p className={styles.empty}>Questa edizione non ha materiali aggiuntivi.</p>}
  </div>;
}

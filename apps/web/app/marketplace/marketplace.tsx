'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import type { DecidePathRequest, Marketplace, PathCard, PathCopy, PathMaterials, PathRelease } from '@mentat/contract';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';
import { Badge, Callout, Spinner, type Tone } from '../ui';
import { learnerError } from '../learner-error';
import { pendingAdoptions } from './pending-adoptions';
import { PathAssets, PathContent, PathEditor } from './path-editor';
import styles from './marketplace.module.css';

type View =
  | { readonly kind: 'board' }
  | { readonly kind: 'editor' }
  | { readonly kind: 'release'; readonly releaseId: string; readonly fromProject?: string }
  | { readonly kind: 'materials'; readonly projectId: string; readonly topic: string };

type Notice = { readonly tone: Tone; readonly text: string } | null;

const STATE: Record<PathCard['state'], { label: string; tone: Tone }> = {
  pending: { label: 'In attesa di approvazione', tone: 'warning' },
  published: { label: 'Pubblicato', tone: 'success' },
  rejected: { label: 'Rifiutato', tone: 'danger' },
  withdrawn: { label: 'Ritirato', tone: 'neutral' },
  superseded: { label: 'Sostituito da un’edizione successiva', tone: 'neutral' },
};

const ERRORS: Record<string, string> = {
  not_found: 'Questo percorso non è più disponibile: potrebbe essere stato ritirato o sostituito.',
  path_unavailable: 'Questa edizione non è più disponibile. Controlla se ne è stata pubblicata un’altra.',
  forbidden: 'Non hai i permessi per questa operazione.',
  stale: 'Il percorso è cambiato nel frattempo. L’elenco è stato aggiornato: controlla e riprova.',
  conflict: 'Il percorso è cambiato nel frattempo. L’elenco è stato aggiornato: controlla e riprova.',
};

function describe(error: unknown): string {
  if (error instanceof MentatApiError) return ERRORS[error.code] ?? learnerError(error.code);
  return 'Il server non ha risposto. Controlla la connessione e riprova.';
}

/** A 4xx is a definitive answer: the command was not applied, so a retry gets a new id. Anything else may have been applied. */
function answered(error: unknown): boolean {
  return error instanceof MentatApiError && error.status >= 400 && error.status < 500;
}

const WITHDRAW_NOTE = 'Il ritiro toglie l’edizione dal catalogo e impedisce nuove adozioni. Le copie personali già create restano a chi le ha adottate e non si possono revocare.';

function languageName(code: string): string {
  try {
    return new Intl.DisplayNames(['it'], { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
}

function day(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : new Intl.DateTimeFormat('it-IT', { dateStyle: 'medium' }).format(date);
}

function hours(minutes: number): string {
  if (minutes < 60) return `${Math.round(minutes)} min`;
  const h = Math.round(minutes / 6) / 10;
  return `${h.toLocaleString('it-IT')} ${h === 1 ? 'ora' : 'ore'}`;
}

function Facts({ card }: { card: PathCard }) {
  const items = [
    `Edizione ${card.edition}`,
    languageName(card.language),
    `${card.concepts} ${card.concepts === 1 ? 'concetto' : 'concetti'}`,
    `circa ${hours(card.minutes)}`,
    card.sourceCount > 0 ? `${card.sourceCount} ${card.sourceCount === 1 ? 'materiale' : 'materiali'}` : null,
    card.exercises > 0 ? `${card.exercises} ${card.exercises === 1 ? 'esercitazione' : 'esercitazioni'}` : null,
    card.artifactCount > 0 ? `${card.artifactCount} ${card.artifactCount === 1 ? 'scheda didattica' : 'schede didattiche'}` : null,
  ].filter((item): item is string => item !== null);
  return <ul className={styles.facts}>{items.map((item) => <li key={item}>{item}</li>)}</ul>;
}

function StateBadge({ state }: { state: PathCard['state'] }) {
  return <Badge tone={STATE[state].tone}>{STATE[state].label}</Badge>;
}

/** Move focus with the controls replaced by a confirmation and back on cancellation. */
function useConfirmation<T extends HTMLElement>() {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const target = useRef<T>(null);
  function toggle(visible: boolean) {
    setOpen(visible);
    requestAnimationFrame(() => (visible ? target.current : trigger.current)?.focus());
  }
  return { open, toggle, trigger, target };
}

/** Two-step withdrawal: the first press explains what a withdrawal cannot undo. */
function Withdraw({ releaseId, label, busy, onConfirm }: { releaseId: string; label: string; busy: boolean; onConfirm: () => void }) {
  const { open: asking, toggle, trigger, target } = useConfirmation<HTMLButtonElement>();
  const noteId = useId();
  if (!asking) return <button data-testid={`marketplace-withdraw-${releaseId}`} ref={trigger} type="button" className="danger" disabled={busy} onClick={() => toggle(true)}>{label}</button>;
  return (
    <div className={styles.confirm} role="group" aria-label="Conferma il ritiro" aria-describedby={noteId}>
      <p id={noteId}>{WITHDRAW_NOTE}</p>
      <div className={styles.actions}>
        <button data-testid={`marketplace-withdraw-confirm-${releaseId}`} ref={target} type="button" className="danger" disabled={busy} aria-busy={busy} aria-describedby={noteId} onClick={onConfirm}>Conferma il ritiro</button>
        <button data-testid={`marketplace-withdraw-cancel-${releaseId}`} type="button" className="ghost" disabled={busy} onClick={() => toggle(false)}>Annulla</button>
      </div>
    </div>
  );
}

export function MarketplaceBoard({ accountId, client, openProject, canPublish, selfHosted }: {
  accountId: string; client: MentatClient; openProject: (id: string) => void; canPublish: boolean; selfHosted: boolean;
}) {
  const adoptions = useMemo(() => pendingAdoptions(accountId), [accountId]);
  const [board, setBoard] = useState<Marketplace | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [view, setView] = useState<View>({ kind: 'board' });
  const [notice, setNotice] = useState<Notice>(null);
  const [query, setQuery] = useState('');
  const [language, setLanguage] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  const loadSeq = useRef(0);
  const working = useRef(false);
  const alive = useRef(true);
  const returnFocus = useRef<HTMLElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const searchId = useId();
  const languageId = useId();

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const reload = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const next = await client.getMarketplace();
      if (!alive.current || seq !== loadSeq.current) return;
      setBoard(next);
      setLanguage((current) => current && next.catalog.some((card) => card.language === current) ? current : '');
      setLoadError(null);
    } catch (error) {
      if (!alive.current || seq !== loadSeq.current) return;
      setLoadError(describe(error));
    }
  }, [client]);

  useEffect(() => { void reload(); }, [reload]);

  const go = useCallback((next: View) => {
    if (next.kind !== 'board') returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setNotice(null);
    setView(next);
  }, []);

  const back = useCallback(() => {
    setView({ kind: 'board' });
    const target = returnFocus.current;
    returnFocus.current = null;
    requestAnimationFrame(() => {
      if (target?.isConnected) target.focus();
      else headingRef.current?.focus();
    });
  }, []);

  /** Runs one action at a time; a second press while the first is in flight does nothing. */
  const act = useCallback(async (key: string, task: () => Promise<void>) => {
    if (working.current) return;
    working.current = true;
    setBusy(key);
    setNotice(null);
    try {
      await task();
    } catch (error) {
      if (alive.current) setNotice({ tone: 'danger', text: describe(error) });
      if (answered(error)) void reload();
    } finally {
      working.current = false;
      if (alive.current) setBusy(null);
    }
  }, [reload]);

  const decide = useCallback((request: DecidePathRequest, done: string, after?: () => void) => act(`decide:${request.releaseId}`, async () => {
    await client.decidePath(request);
    if (!alive.current) return;
    setNotice({ tone: 'success', text: done });
    after?.();
    await reload();
  }), [act, client, reload]);

  const follow = useCallback((copy: PathCopy, next: boolean) => act(`follow:${copy.projectId}`, async () => {
    const updated = await client.followPath({ projectId: copy.projectId, follow: next });
    if (!alive.current) return;
    setBoard((current) => current && { ...current, copies: current.copies.map((item) => item.projectId === updated.projectId ? updated : item) });
    setNotice({ tone: 'success', text: next ? `Segui «${updated.topic}»: vedrai qui le nuove edizioni.` : `Non segui più «${updated.topic}».` });
  }), [act, client]);

  const languages = useMemo(() => [...new Set((board?.catalog ?? []).map((card) => card.language))].sort(), [board]);
  const visible = useMemo(() => {
    const words = query.trim().toLocaleLowerCase('it').split(/\s+/).filter(Boolean);
    return (board?.catalog ?? []).filter((card) => {
      if (language && card.language !== language) return false;
      const haystack = `${card.title} ${card.byline} ${card.summary}`.toLocaleLowerCase('it');
      return words.every((word) => haystack.includes(word));
    });
  }, [board, query, language]);

  if (view.kind === 'editor') {
    return (
      <div className={styles.board}>
        <PathEditor
          client={client}
          copies={board?.copies ?? []}
          onCancel={back}
          onSubmitted={(card) => {
            back();
            setNotice({ tone: 'success', text: `«${card.title}» è stato inviato. Comparirà nel catalogo dopo l’approvazione di un amministratore.` });
            void reload();
          }}
        />
      </div>
    );
  }

  if (view.kind === 'release') {
    return (
      <div className={styles.board}>
        <button data-testid="marketplace-back-from-release" type="button" className={`ghost ${styles.back}`} disabled={busy !== null} onClick={back}>Torna ai percorsi</button>
        {notice && <Callout tone={notice.tone} role={notice.tone === 'danger' ? 'alert' : 'status'}>{notice.text}</Callout>}
        <ReleaseDetail
          key={view.releaseId}
          client={client}
          adoptions={adoptions}
          releaseId={view.releaseId}
          fromProject={view.fromProject}
          canModerate={board?.canModerate ?? false} selfHosted={selfHosted}
          busy={busy}
          act={act}
          decide={decide}
          onGone={reload}
          onAdopted={openProject}
          onDecided={back}
        />
      </div>
    );
  }

  if (view.kind === 'materials') {
    return (
      <div className={styles.board}>
        <button data-testid="marketplace-back-from-materials" type="button" className={`ghost ${styles.back}`} onClick={back}>Torna ai percorsi</button>
        <CopyMaterials key={view.projectId} client={client} projectId={view.projectId} topic={view.topic} openProject={openProject} />
      </div>
    );
  }

  const copies = board?.copies ?? [];
  const mine = board?.mine ?? [];
  const moderation = board?.moderation.filter(card => selfHosted || !card.mine) ?? [];

  return (
    <div className={styles.board}>
      <a data-testid="marketplace-projects" className={styles.back} href="/">Torna ai progetti</a>
      <header className={styles.top}>
        <div>
          <h1 ref={headingRef} tabIndex={-1}>Percorsi condivisi</h1>
          <p className={styles.lede}>Percorsi pubblicati da chi usa questa istanza. Adottarne uno crea un tuo progetto indipendente.</p>
        </div>
        {canPublish && <button data-testid="marketplace-publish" type="button" className="primary" disabled={!board} onClick={() => go({ kind: 'editor' })}>Pubblica un percorso</button>}
      </header>

      {notice && <Callout tone={notice.tone} role={notice.tone === 'danger' ? 'alert' : 'status'}>{notice.text}</Callout>}
      {loadError && (
        <Callout tone="danger" role="alert" action={<button data-testid="marketplace-retry" type="button" onClick={() => void reload()}>Riprova</button>}>
          {board ? `Aggiornamento non riuscito: ${loadError}` : loadError}
        </Callout>
      )}
      {!board && !loadError && <p className={styles.loading}><Spinner />Caricamento dei percorsi…</p>}

      {board && board.canModerate && (
        <section className={styles.section} aria-labelledby={`${searchId}-mod`}>
          <h2 id={`${searchId}-mod`}>Da approvare {moderation.length > 0 && <Badge tone="warning">{moderation.length}</Badge>}</h2>
          {moderation.length === 0
            ? <p className={styles.empty}>Nessuna proposta in attesa.</p>
            : (
              <ul className={styles.list}>
                {moderation.map((card) => (
                  <li key={card.releaseId} className={styles.item}>
                    <div className={styles.itemHead}>
                      <h3 id={`m-${card.releaseId}`}>{card.title}</h3>
                      <StateBadge state={card.state} />
                    </div>
                    <p className={styles.byline}>di {card.byline} · inviato il {day(card.createdAt)}</p>
                    <Facts card={card} />
                    <div className={styles.actions}>
                      <button data-testid={`marketplace-review-${card.releaseId}`} type="button" className="primary" aria-describedby={`m-${card.releaseId}`} onClick={() => go({ kind: 'release', releaseId: card.releaseId })}>Esamina la proposta</button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
        </section>
      )}

      {copies.length > 0 && (
        <section className={styles.section} aria-labelledby={`${searchId}-copies`}>
          <h2 id={`${searchId}-copies`}>I tuoi progetti da percorsi</h2>
          <ul className={styles.list}>
            {copies.map((copy) => {
              const update = copy.following && copy.pathId !== null && copy.latest && copy.latest.edition > copy.edition ? copy.latest : null;
              const titleId = `c-${copy.projectId}`;
              return (
                <li key={copy.projectId} className={styles.item}>
                  <div className={styles.itemHead}>
                    <h3 id={titleId}>{copy.topic}</h3>
                    <span className={styles.meta}>Edizione {copy.edition}</span>
                  </div>
                  {update && (
                    <p className={styles.update} role="status">
                      È disponibile l’edizione {update.edition}. Puoi adottarla come nuovo progetto: questo resta com’è, con i tuoi progressi.
                    </p>
                  )}
                  {copy.pathId === null && <p className={styles.note}>Il percorso d’origine non esiste più: non ci saranno nuove edizioni. Il progetto e i suoi materiali restano tuoi.</p>}
                  <div className={styles.actions}>
                    <button data-testid={`marketplace-open-${copy.projectId}`} type="button" className="primary" aria-describedby={titleId} onClick={() => openProject(copy.projectId)}>Apri il progetto</button>
                    <button data-testid={`marketplace-materials-${copy.projectId}`} type="button" aria-describedby={titleId} onClick={() => go({ kind: 'materials', projectId: copy.projectId, topic: copy.topic })}>Materiali</button>
                    {update && <button data-testid={`marketplace-update-${copy.projectId}`} type="button" aria-describedby={titleId} onClick={() => go({ kind: 'release', releaseId: update.releaseId, fromProject: copy.projectId })}>Vedi l’edizione {update.edition}</button>}
                    {copy.pathId !== null && (
                      <button data-testid={`marketplace-follow-${copy.projectId}`} type="button" className="ghost" aria-describedby={titleId} aria-pressed={copy.following} disabled={busy !== null} aria-busy={busy === `follow:${copy.projectId}`} onClick={() => void follow(copy, !copy.following)}>
                        {copy.following ? 'Smetti di seguire' : 'Segui le nuove edizioni'}
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {board && (
        <section className={styles.section} aria-labelledby={`${searchId}-catalog`}>
          <h2 id={`${searchId}-catalog`}>Catalogo</h2>
          <div role="search" className={styles.filters}>
            <div className={styles.filter}>
              <label htmlFor={searchId}>Cerca</label>
              <input data-testid="marketplace-search" id={searchId} type="search" value={query} placeholder="Titolo, autore o argomento" onChange={(event) => setQuery(event.target.value)} />
            </div>
            {languages.length > 1 && (
              <div className={styles.filter}>
                <label htmlFor={languageId}>Lingua</label>
                <select data-testid="marketplace-language" id={languageId} value={language} onChange={(event) => setLanguage(event.target.value)}>
                  <option value="">Tutte</option>
                  {languages.map((code) => <option key={code} value={code}>{languageName(code)}</option>)}
                </select>
              </div>
            )}
          </div>
          <p className={styles.count} aria-live="polite">
            {board.catalog.length === 0 ? 'Il catalogo è ancora vuoto.' : visible.length === 0 ? 'Nessun percorso corrisponde alla ricerca.' : `${visible.length} ${visible.length === 1 ? 'percorso' : 'percorsi'}`}
          </p>
          {visible.length > 0 && (
            <ul className={styles.grid}>
              {visible.map((card) => (
                <li key={card.releaseId} className={styles.item}>
                  <h3 className={styles.cardTitle}>
                    <button data-testid={`marketplace-detail-${card.releaseId}`} type="button" className={styles.titleButton} onClick={() => go({ kind: 'release', releaseId: card.releaseId })}>{card.title}</button>
                  </h3>
                  <p className={styles.byline}>di {card.byline}</p>
                  <p className={styles.summary}>{card.summary}</p>
                  <Facts card={card} />
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {mine.length > 0 && (
        <section className={styles.section} aria-labelledby={`${searchId}-mine`}>
          <h2 id={`${searchId}-mine`}>Le tue pubblicazioni</h2>
          <ul className={styles.list}>
            {mine.map((card) => {
              const titleId = `p-${card.releaseId}`;
              return (
                <li key={card.releaseId} className={styles.item}>
                  <div className={styles.itemHead}>
                    <h3 id={titleId}>{card.title}</h3>
                    <StateBadge state={card.state} />
                  </div>
                  <p className={styles.meta}>Edizione {card.edition} · inviata il {day(card.createdAt)}{card.publishedAt ? ` · pubblicata il ${day(card.publishedAt)}` : ''}</p>
                  {card.reason && <p className={styles.reason}><strong>Motivazione:</strong> {card.reason}</p>}
                  <div className={styles.actions}>
                    <button data-testid={`marketplace-inspect-${card.releaseId}`} type="button" aria-describedby={titleId} onClick={() => go({ kind: 'release', releaseId: card.releaseId })}>Rivedi</button>
                    {(card.state === 'pending' || card.state === 'published') && (
                      <Withdraw releaseId={card.releaseId}
                        label={card.state === 'pending' ? 'Ritira la proposta' : 'Ritira dal catalogo'}
                        busy={busy !== null}
                        onConfirm={() => void decide({ releaseId: card.releaseId, action: 'withdraw' }, `«${card.title}» è stato ritirato.`)}
                      />
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}

interface ReleaseDetailProps {
  readonly client: MentatClient;
  readonly adoptions: ReturnType<typeof pendingAdoptions>;
  readonly releaseId: string;
  readonly fromProject: string | undefined;
  readonly canModerate: boolean;
  readonly selfHosted: boolean;
  readonly busy: string | null;
  readonly act: (key: string, task: () => Promise<void>) => Promise<void>;
  readonly decide: (request: DecidePathRequest, done: string, after?: () => void) => Promise<void>;
  readonly onGone: () => unknown;
  readonly onAdopted: (projectId: string) => void;
  readonly onDecided: () => void;
}

function ReleaseDetail({ client, adoptions, releaseId, fromProject, canModerate, selfHosted, busy, act, decide, onGone, onAdopted, onDecided }: ReleaseDetailProps) {
  const [release, setRelease] = useState<PathRelease | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [uncertain, setUncertain] = useState(() => adoptions.read(releaseId));
  const [topic, setTopic] = useState(uncertain?.topic ?? '');
  const [following, setFollowing] = useState(uncertain?.follow ?? false);
  const [reason, setReason] = useState('');
  const rejection = useConfirmation<HTMLTextAreaElement>();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const ids = useId();

  const load = useCallback(async (signal: { stale: boolean }) => {
    setError(null);
    try {
      const next = await client.getPathRelease(releaseId);
      if (signal.stale) return;
      setRelease(next);
      setTopic((current) => current || next.template.title);
      requestAnimationFrame(() => headingRef.current?.focus());
    } catch (cause) {
      if (signal.stale) return;
      setError(describe(cause));
      if (answered(cause)) onGone();
    }
  }, [client, releaseId, onGone]);

  useEffect(() => {
    const signal = { stale: false };
    void load(signal);
    return () => { signal.stale = true; };
  }, [load]);

  if (error && !release) {
    return <Callout tone="danger" role="alert" action={<button data-testid="marketplace-retry-release" type="button" onClick={() => void load({ stale: false })}>Riprova</button>}>{error}</Callout>;
  }
  if (!release) return <p className={styles.loading}><Spinner />Caricamento del percorso…</p>;

  const { card, template } = release;
  const trimmed = topic.trim();
  const pending = busy !== null;
  const moderating = canModerate && (selfHosted || !card.mine) && card.state === 'pending';

  const adopt = (event: FormEvent) => {
    event.preventDefault();
    if (!trimmed) return;
    const request = uncertain ?? { commandId: newCommandId(), releaseId: card.releaseId, follow: following, topic: trimmed };
    void act(`adopt:${card.releaseId}`, async () => {
      adoptions.start(request);
      try {
        const receipt = await client.adoptPath(request);
        adoptions.forget(releaseId);
        onAdopted(receipt.projectId);
      } catch (cause) {
        if (cause instanceof MentatApiError && [400, 404, 409].includes(cause.status)) {
          adoptions.forget(releaseId);
          setUncertain(null);
          if (cause.status !== 400) onDecided();
        } else {
          // Losing connectivity or the login while retrying does not prove that the first request failed.
          setUncertain(request);
        }
        throw cause;
      }
    });
  };

  const reject = (event: FormEvent) => {
    event.preventDefault();
    const text = reason.trim();
    if (!text) return;
    void decide({ releaseId: card.releaseId, action: 'reject', reason: text }, `«${card.title}» è stato rifiutato con motivazione.`, onDecided);
  };

  return (
    <article className={styles.detail} aria-labelledby={`${ids}-title`}>
      <header className={styles.detailHead}>
        <div className={styles.itemHead}>
          <h2 lang={card.language} id={`${ids}-title`} ref={headingRef} tabIndex={-1}>{card.title}</h2>
          <StateBadge state={card.state} />
        </div>
        <p className={styles.byline}>di {card.byline}{card.publishedAt ? ` · pubblicato il ${day(card.publishedAt)}` : ''}</p>
        <Facts card={card} />
        {card.reason && <p className={styles.reason}><strong>Motivazione:</strong> {card.reason}</p>}
      </header>

      <PathContent template={template} inspect={moderating} />

      {moderating && (
        <section className={styles.panel} aria-labelledby={`${ids}-review`}>
          <h3 id={`${ids}-review`}>Revisione</h3>
          <p className={styles.note}>Se approvi, tutti gli utenti di questa istanza potranno adottare l’edizione che hai appena esaminato.</p>
          <div className={styles.actions}>
            <button data-testid="marketplace-approve" type="button" className="primary" disabled={pending} aria-busy={busy === `decide:${card.releaseId}`} onClick={() => void decide({ releaseId: card.releaseId, action: 'approve' }, `«${card.title}» è ora nel catalogo.`, onDecided)}>Approva e pubblica</button>
            {!rejection.open && <button data-testid="marketplace-reject" ref={rejection.trigger} type="button" className="danger" disabled={pending} onClick={() => rejection.toggle(true)}>Rifiuta…</button>}
          </div>
          {rejection.open && (
            <form className={styles.form} onSubmit={reject}>
              <label htmlFor={`${ids}-reason`}>Motivazione per l’autore</label>
              <textarea data-testid="marketplace-rejection-reason" ref={rejection.target} id={`${ids}-reason`} value={reason} maxLength={600} rows={3} required onChange={(event) => setReason(event.target.value)} />
              <div className={styles.actions}>
                <button data-testid="marketplace-reject-confirm" type="submit" className="danger" disabled={pending || !reason.trim()}>Rifiuta con motivazione</button>
                <button data-testid="marketplace-reject-cancel" type="button" className="ghost" disabled={pending} onClick={() => rejection.toggle(false)}>Annulla</button>
              </div>
            </form>
          )}
        </section>
      )}

      {card.state === 'published' && (
        <section className={styles.panel} aria-labelledby={`${ids}-adopt`}>
          <h3 id={`${ids}-adopt`}>{fromProject ? `Adotta l’edizione ${card.edition} come nuovo progetto` : 'Adotta il percorso'}</h3>
          <p className={styles.note}>
            Nasce un tuo progetto con il Tutor, la roadmap, il pre-test e le valutazioni di sempre. Le esercitazioni del percorso servono per verificarti da solo e non danno punteggio.
            {fromProject ? ' Il progetto che stai seguendo resta com’è, con i tuoi progressi.' : ''}
          </p>
          <form className={styles.form} onSubmit={adopt}>
            <label htmlFor={`${ids}-topic`}>Nome del tuo progetto</label>
            <input data-testid="marketplace-topic" id={`${ids}-topic`} value={topic} disabled={pending || !!uncertain} maxLength={100} required onChange={(event) => setTopic(event.target.value)} />
            <label className={styles.check}>
              <input data-testid="marketplace-follow-adoption" type="checkbox" checked={following} disabled={pending || !!uncertain} onChange={(event) => setFollowing(event.target.checked)} />
              Mostrami le nuove edizioni in Percorsi condivisi
            </label>
            {uncertain && <p className={styles.note} role="status">Non è arrivata la conferma. Riprendi la richiesta per aprire il progetto se è già stato creato, senza duplicarlo.</p>}
            <div className={styles.actions}>
              <button data-testid="marketplace-adopt" type="submit" disabled={pending || !trimmed} aria-busy={busy === `adopt:${card.releaseId}`}>
                {uncertain ? 'Riprendi l’adozione' : 'Crea il mio progetto'}
              </button>
              {uncertain && <button data-testid="marketplace-new-adoption" type="button" className="ghost" disabled={pending} onClick={() => {
                adoptions.forget(releaseId);
                setUncertain(null);
              }}>Prepara un’altra copia</button>}
            </div>
          </form>
        </section>
      )}

      {(card.state === 'pending' || card.state === 'published') && (card.mine || canModerate) && (
        <div className={styles.actions}>
          <Withdraw releaseId={card.releaseId}
            label={card.state === 'pending' ? 'Ritira la proposta' : 'Ritira dal catalogo'}
            busy={pending}
            onConfirm={() => void decide({ releaseId: card.releaseId, action: 'withdraw' }, `«${card.title}» è stato ritirato.`, onDecided)}
          />
        </div>
      )}
    </article>
  );
}

function CopyMaterials({ client, projectId, topic, openProject }: { client: MentatClient; projectId: string; topic: string; openProject: (id: string) => void }) {
  const [materials, setMaterials] = useState<PathMaterials | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let stale = false;
    setError(null);
    client.getPathMaterials(projectId).then(
      (next) => { if (!stale) setMaterials(next); },
      (cause: unknown) => { if (!stale) setError(describe(cause)); },
    );
    return () => { stale = true; };
  }, [client, projectId, attempt]);

  return (
    <section className={styles.detail} aria-label={`Materiali di ${topic}`}>
      <header className={styles.detailHead}>
        <div className={styles.itemHead}>
          <h2>{topic}</h2>
          <button data-testid="marketplace-open-materials-project" type="button" className="primary" onClick={() => openProject(projectId)}>Apri il progetto</button>
        </div>
        {materials && <p className={styles.byline}>Da «{materials.title}» di {materials.byline} · edizione {materials.edition}</p>}
      </header>
      {error && <Callout tone="danger" role="alert" action={<button data-testid="marketplace-retry-materials" type="button" onClick={() => setAttempt((n) => n + 1)}>Riprova</button>}>{error}</Callout>}
      {!materials && !error && <p className={styles.loading}><Spinner />Caricamento dei materiali…</p>}
      {materials && <PathAssets materials={materials} />}
    </section>
  );
}

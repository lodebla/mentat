'use client';

import { useComposer } from './use-composer';
import { isVerificationDraft } from './tutor-commands';
import { useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type KeyboardEvent } from 'react';
import { retryMessage, TutorDraftContext, type UnsentMessage } from './tutor-drafts';
import { UnsentMessages } from './unsent-messages';
import { TutorFailure } from './tutor-failure';
import type { Conversation, ProjectSnapshot, SendPreparationMessageRequest, RetryTutorRequest, StopTutorRequest } from '@mentat/contract';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';
import type { ProvisionalDisplay } from './provisional-state';
import { TutorMarkdown } from './tutor-markdown';
import { Icon } from './icons';
import { NotebookCitations, SaveTutorSelection } from './notebook-context';
import { WebSuggestions } from './web-search';

const PREPARATION_CLOSED = 'La preparazione è conclusa: scrivi al Tutor dalla conversazione di studio.';

/**
 * TUTORPREP: the messages written to the Tutor while the project was in preparation. The snapshot carries the latest page; what scrolled
 * out of it and the older pages asked for are kept here, as in the study conversation.
 */
export function PreparationLog({ projectId, conversation, client }: { projectId: string; conversation: Conversation; client: MentatClient }) {
  const [loaded, setLoaded] = useState<{ entries: Conversation['entries']; cursor: number | undefined } | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!conversation.entries.length) return;
    setLoaded((current) => {
      const first = conversation.entries[0]!.seq;
      if (!current || (current.entries.at(-1)?.seq ?? first) < first) return { entries: conversation.entries, cursor: conversation.olderCursor };
      return { entries: [...current.entries.filter((entry) => entry.seq < first), ...conversation.entries], cursor: conversation.olderCursor === undefined ? undefined : current.cursor };
    });
  }, [conversation]);
  const entries = loaded ? [...loaded.entries.filter((entry) => !conversation.entries.length || entry.seq < conversation.entries[0]!.seq), ...conversation.entries] : conversation.entries;
  const cursor = loaded ? loaded.cursor : conversation.olderCursor;
  async function showOlder() {
    if (cursor === undefined || conversation.sessionId === null || loading) return;
    setLoading(true);
    setFailed(false);
    try {
      const page = await client.getConversationPage(projectId, { sessionId: conversation.sessionId, before: cursor });
      setLoaded({ entries: [...page.entries, ...entries], cursor: page.olderCursor });
    } catch {
      setFailed(true);
    } finally { setLoading(false); }
  }
  return <>
    {cursor !== undefined && <div className="tutor-older"><button type="button" className="ghost small" data-testid="preparation-show-older" disabled={loading} aria-busy={loading} onClick={() => void showOlder()}>Mostra messaggi precedenti</button></div>}
    {failed && <p role="alert">Non è stato possibile caricare i messaggi precedenti. Riprova.</p>}
    <div className="tutor-log" aria-live="polite" aria-relevant="additions text">
      {entries.map((entry) => <div key={entry.entryId} className="tutor-entry" data-entry-id={entry.entryId} tabIndex={-1} data-author={entry.author} data-interrupted={entry.interrupted || undefined}>
        {entry.author === 'tutor'
          ? <div className="tutor-text"><strong>Tutor:</strong> <TutorMarkdown text={entry.text} /></div>
          : <p className="tutor-text"><strong>Tu:</strong> <span style={{ whiteSpace: 'pre-wrap' }}>{entry.text}</span></p>}
        <WebSuggestions entry={entry} />
        <NotebookCitations entryId={entry.entryId} />
        {entry.interrupted && <p className="tutor-note" data-tone="danger">risposta interrotta{entry.interruptionReason && ` · ${entry.interruptionReason}`}</p>}
        {entry.delivery === 'queued' && <p className="tutor-note">{entry.deliveryNote ?? 'in coda'}</p>}
      </div>)}
    </div>
  </>;
}

/**
 * TUTORPREP: while the project is in preparation the learner may write to the Tutor, at the end of the preparation thread. The Tutor explains
 * and points to the step to take; the cards above (competenze, roadmap) stay the only commands.
 */
export function PreparationConversation({ snapshot, provisionals }: { snapshot: ProjectSnapshot; provisionals: readonly ProvisionalDisplay[] }) {
  const client = useMemo(() => new MentatClient(), []);
  const conversation = snapshot.preparation;
  const sessionId = conversation?.sessionId ?? null;
  const draft = useContext(TutorDraftContext)!.preparation(snapshot.projectId);
  const { text, unsent, sending } = useSyncExternalStore(draft.subscribe, draft.snapshot, draft.snapshot);
  const verifying = isVerificationDraft(text);
  const composer = useComposer(text);
  const [retrying, setRetrying] = useState(false);
  const pending = retrying || sending > 0;
  const [stopping, setStopping] = useState(false);
  const [message, setMessage] = useState('');
  const stopCommand = useRef<StopTutorRequest | null>(null);
  const responding = conversation?.status === 'responding';
  const version = snapshot.focus.activationVersion;
  async function send(entry?: UnsentMessage<SendPreparationMessageRequest>) {
    if (pending || (!entry && (!text.trim() || verifying))) return;
    setMessage('');
    const command = entry ? retryMessage(entry, version)
      : draft.previous((old) => old.text === text && old.expectedActivationVersion === version)
        ?? { commandId: newCommandId(), expectedActivationVersion: version, text };
    try {
      await draft.deliver(command, entry ?? 'composer', (request) => client.sendPreparationMessage(snapshot.projectId, request));
    } catch (error) {
      setMessage(error instanceof MentatApiError && error.code === 'conflict' ? PREPARATION_CLOSED : 'Il messaggio non è stato inviato. Riprova.');
    }
  }
  async function retryTurn(command: RetryTutorRequest) {
    setRetrying(true);
    setMessage('');
    try {
      await client.retryTutor(snapshot.projectId, command);
    } finally { setRetrying(false); }
  }
  async function stopTurn() {
    const turnId = conversation?.turnId;
    if (!sessionId || !turnId || !responding || stopping) return;
    setStopping(true);
    setMessage('');
    try {
      const previous = stopCommand.current;
      const command = previous?.turnId === turnId ? previous : { commandId: newCommandId(), sessionId, turnId, expectedActivationVersion: version };
      stopCommand.current = command;
      await client.stopTutor(snapshot.projectId, command);
      stopCommand.current = null;
    } catch {
      setMessage('Non è stato possibile fermare il Tutor. Riprova.');
    } finally { setStopping(false); }
  }
  function submit(event: FormEvent<HTMLFormElement>) { event.preventDefault(); void send(); }
  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.altKey && event.key === '.' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void stopTurn();
      return;
    }
    if (event.key !== 'Enter' || event.nativeEvent.isComposing || (event.shiftKey && !event.ctrlKey && !event.metaKey)) return;
    event.preventDefault();
    void send();
  }
  const composerId = `preparation-message-${snapshot.projectId}`;
  const turnProvisionals = provisionals.filter((provisional) => provisional.turnId !== null);
  return <section className="preparation-conversation" aria-label="Conversazione della preparazione" data-testid={`preparation-conversation-${snapshot.projectId}`}>
    <SaveTutorSelection />
    {conversation && conversation.entries.length > 0
      ? <PreparationLog projectId={snapshot.projectId} conversation={conversation} client={client} />
      : <p className="preparation-hint">Hai un dubbio sulle competenze o sulla roadmap? Chiedi al Tutor: ti spiega e ti indica il passo da fare. Confermi e approvi dalle schede.</p>}
    {turnProvisionals.map((provisional) => provisional.state === 'provider_busy'
      ? <p key={`${provisional.turnId}:busy`} role="status">{provisional.text}</p>
      : provisional.text && provisional.state === 'streaming' ? <div key={provisional.turnId} className="tutor-provisional" aria-hidden="true"><strong>Tutor:</strong> <TutorMarkdown text={provisional.text} /></div> : null)}
    {responding && <p role="status" className="tutor-typing"><span className="tutor-typing-dots" aria-hidden="true"><i /><i /><i /></span>Il Tutor sta rispondendo…</p>}
    {conversation?.status === 'failed' && <TutorFailure key={`${conversation.turnId}:${version}`}
      conversation={conversation} version={version} prefix="preparation" pending={pending} onRetry={retryTurn} />}
    {verifying && <p role="alert" className="tutor-composer-alert">La verifica privata si usa nella chat di studio. Non invierò il testo al Tutor.</p>}
    {message && <p role="alert" className="tutor-composer-alert">{message}{message !== PREPARATION_CLOSED && <> <a href="/account" data-testid="preparation-error-account">Controlla modelli e provider</a></>}</p>}
    <form className="tutor-composer" onSubmit={submit}><div className="tutor-composer-fields">
      <label htmlFor={composerId} className="visually-hidden">Messaggio al Tutor</label>
      <div className="tutor-composer-box">
        <div className="tutor-composer-row">
          <textarea ref={composer} id={composerId} data-testid="preparation-message" rows={1} placeholder="Scrivi al Tutor…" aria-describedby={`${composerId}-hint`} value={text} onChange={(event) => draft.edit(event.target.value)} onKeyDown={keyDown} />
          <div className="tutor-composer-actions">
            {responding && <button type="button" className="ghost" data-testid="preparation-stop" aria-keyshortcuts="Alt+." disabled={stopping} aria-busy={stopping} onClick={() => void stopTurn()}><Icon name="x" />Ferma</button>}
            <button type="submit" className="tutor-send" data-testid="preparation-send" disabled={pending || !text.trim() || verifying} aria-busy={pending}><Icon name="arrowRight" />Invia</button>
          </div>
        </div>
      </div>
      <div className="tutor-composer-meta">
        <p id={`${composerId}-hint`} className="tutor-composer-hint">Invio per inviare · Maiusc+Invio per andare a capo · Alt+. per fermare il Tutor</p>
      </div>
      <UnsentMessages messages={unsent} pending={pending} onRetry={(entry) => void send(entry)} />
    </div></form>
  </section>;
}

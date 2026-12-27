'use client';

import { useComposer } from './use-composer';
import { isVerificationDraft } from './tutor-commands';
import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { Conversation, ProjectSnapshot, SendPreparationMessageRequest, StartTutorRequest, StopTutorRequest } from '@mentat/contract';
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
  const [text, setText] = useState('');
  const verifying = isVerificationDraft(text);
  const composer = useComposer(text);
  const [pending, setPending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [message, setMessage] = useState('');
  // A message that failed for a transient reason is sent again with its own command; one the server refused is a new request.
  const failedCommand = useRef<SendPreparationMessageRequest | null>(null);
  const retryCommand = useRef<StartTutorRequest | null>(null);
  const stopCommand = useRef<StopTutorRequest | null>(null);
  const responding = conversation?.status === 'responding';
  const version = snapshot.focus.activationVersion;
  async function send() {
    const value = text;
    if (!value.trim() || pending || verifying) return;
    setPending(true);
    setMessage('');
    const previous = failedCommand.current;
    const command = previous && previous.text === value && previous.expectedActivationVersion === version ? previous : { commandId: newCommandId(), expectedActivationVersion: version, text: value };
    setText('');
    try {
      await client.sendPreparationMessage(snapshot.projectId, command);
      failedCommand.current = null;
    } catch (error) {
      failedCommand.current = !(error instanceof MentatApiError) || error.status >= 500 ? command : null;
      setText((current) => current === '' ? value : current);
      setMessage(error instanceof MentatApiError && error.code === 'conflict' ? PREPARATION_CLOSED : 'Il messaggio non è stato inviato. Riprova.');
    } finally { setPending(false); }
  }
  async function retryTurn() {
    if (!sessionId || pending || responding) return;
    setPending(true);
    setMessage('');
    try {
      const previous = retryCommand.current;
      const command = previous?.sessionId === sessionId && previous.expectedActivationVersion === version ? previous : { commandId: newCommandId(), sessionId, expectedActivationVersion: version };
      retryCommand.current = command;
      await client.retryTutor(snapshot.projectId, command);
      retryCommand.current = null;
    } catch {
      setMessage('Non è stato possibile riprovare. Riprova.');
    } finally { setPending(false); }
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
    {conversation?.status === 'failed' && <div role="alert" className="tutor-callout" data-tone="danger"><Icon name="error" /><p>{conversation.message}.{conversation.unavailability === 'reconnect_required' && <> <a href="/account" data-testid="preparation-failure-account">Account</a></>}</p><button type="button" data-testid="preparation-retry-turn" disabled={pending} aria-busy={pending} onClick={() => void retryTurn()}><Icon name="repeat" />Riprova</button></div>}
    {verifying && <p role="alert" className="tutor-composer-alert">La verifica privata si usa nella chat di studio. Non invierò il testo al Tutor.</p>}
    {message && <p role="alert" className="tutor-composer-alert">{message}{message !== PREPARATION_CLOSED && <> <a href="/account" data-testid="preparation-error-account">Controlla modelli e provider</a></>}</p>}
    <form className="tutor-composer" onSubmit={submit}><div className="tutor-composer-fields">
      <label htmlFor={composerId} className="visually-hidden">Messaggio al Tutor</label>
      <div className="tutor-composer-box">
        <div className="tutor-composer-row">
          <textarea ref={composer} id={composerId} data-testid="preparation-message" rows={1} placeholder="Scrivi al Tutor…" aria-describedby={`${composerId}-hint`} value={text} onChange={(event) => setText(event.target.value)} onKeyDown={keyDown} />
          <div className="tutor-composer-actions">
            {responding && <button type="button" className="ghost" data-testid="preparation-stop" aria-keyshortcuts="Alt+." disabled={stopping} aria-busy={stopping} onClick={() => void stopTurn()}><Icon name="x" />Ferma</button>}
            <button type="submit" className="tutor-send" data-testid="preparation-send" disabled={!text.trim() || verifying} aria-busy={pending}><Icon name="arrowRight" />Invia</button>
          </div>
        </div>
      </div>
      <div className="tutor-composer-meta">
        <p id={`${composerId}-hint`} className="tutor-composer-hint">Invio per inviare · Maiusc+Invio per andare a capo · Alt+. per fermare il Tutor</p>
      </div>
    </div></form>
  </section>;
}

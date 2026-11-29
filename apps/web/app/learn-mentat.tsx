'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { AcceptedReceipt, LearnMentatStatus } from '@mentat/contract';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';
import { learnerError } from './learner-error';

type StatusState = { readonly kind: 'loading' } | { readonly kind: 'unavailable' } | { readonly kind: 'ready'; readonly status: LearnMentatStatus };

interface PendingCommand { readonly commandId: string; readonly url: string; readonly ref: string }

/**
 * «Impara Mentat»: the project that studies the repository of the installed build. A build with a commit needs one click;
 * a build without one (local development) asks for URL and reference, proposing the version tag.
 */
export function LearnMentat({ client, disclosureText, disclosuresReady, onAccepted, onMessage }: {
  client: MentatClient;
  disclosureText: string;
  disclosuresReady: boolean;
  onAccepted: (receipt: AcceptedReceipt) => void;
  onMessage: (message: string) => void;
}) {
  const [state, setState] = useState<StatusState>({ kind: 'loading' });
  const [url, setUrl] = useState<string | null>(null);
  const [ref, setRef] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef<PendingCommand | null>(null);

  useEffect(() => {
    let current = true;
    client.getLearnMentatStatus()
      .then((status) => { if (current) setState({ kind: 'ready', status }); })
      .catch(() => { if (current) setState({ kind: 'unavailable' }); });
    return () => { current = false; };
  }, [client]);

  if (state.kind === 'loading') return null;
  if (state.kind === 'unavailable') {
    return <section aria-label="Impara Mentat"><h2>Impara Mentat</h2><p>{learnerError('configuration_error')}</p></section>;
  }
  const { status } = state;
  const withoutCommit = status.commit === null;
  const chosenUrl = (url ?? status.repositoryUrl).trim();
  const chosenRef = (ref ?? status.proposedRef ?? '').trim();
  const remote = !chosenUrl.startsWith('local:');

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // An unconfirmed command is retried with the same identity only for the same choice.
    const previous = pending.current;
    const command = previous && previous.url === chosenUrl && previous.ref === chosenRef ? previous : { commandId: newCommandId(), url: chosenUrl, ref: chosenRef };
    pending.current = command;
    setBusy(true);
    onMessage('Creazione di «Impara Mentat»…');
    try {
      const receipt = await client.createLearnMentatProject({ commandId: command.commandId, ...(withoutCommit ? { url: command.url, ref: command.ref } : {}) });
      pending.current = null;
      onMessage('Progetto creato. Importazione del repository in corso.');
      onAccepted(receipt);
    } catch (error) {
      onMessage(error instanceof MentatApiError && error.code === 'configuration_error'
        ? learnerError('configuration_error')
        : 'Impossibile creare «Impara Mentat». Controlla indirizzo e riferimento e riprova.');
    } finally {
      setBusy(false);
    }
  }

  return <section aria-label="Impara Mentat">
    <h2>Impara Mentat</h2>
    <form onSubmit={(event) => void create(event)}>
      {withoutCommit ? (
        <>
          <p>Questa build non indica un commit: scegli il repository e il riferimento da studiare{status.proposedRef ? ` (proposto il tag della versione ${status.version})` : ''}.</p>
          <label htmlFor="learn-mentat-url">URL del repository</label>
          <input id="learn-mentat-url" data-testid="learn-mentat-url" value={url ?? status.repositoryUrl} onChange={(event) => setUrl(event.currentTarget.value)} maxLength={2048} required disabled={busy} />
          <label htmlFor="learn-mentat-ref">Branch, tag o commit</label>
          <input id="learn-mentat-ref" data-testid="learn-mentat-ref" value={ref ?? status.proposedRef ?? ''} onChange={(event) => setRef(event.currentTarget.value)} maxLength={1024} required disabled={busy} />
        </>
      ) : (
        <p>Studia il codice della versione installata ({status.version}, commit {status.commit?.slice(0, 12)}).</p>
      )}
      <p>Il contenuto verrà inviato a: {disclosureText}.{!remote && ' La cartella locale è privata e non viene inviata nel livello Contenuti.'}</p>
      <button type="submit" data-testid="learn-mentat-create" disabled={busy || !disclosuresReady}>Impara Mentat</button>
    </form>
  </section>;
}

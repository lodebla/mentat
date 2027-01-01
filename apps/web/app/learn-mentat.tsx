'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { AcceptedReceipt, LearnMentatStatus } from '@mentat/contract';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';
import { learnerError } from './learner-error';
import { Icon } from './icons';
import { Badge, Field } from './ui';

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

  const heading = <header className="learn-head"><span className="learn-icon"><Icon name="book" /></span><h2>Impara Mentat</h2></header>;
  if (state.kind === 'loading') {
    return <section aria-label="Impara Mentat" aria-busy="true" className="card learn">{heading}<div className="skeleton learn-skeleton" /></section>;
  }
  if (state.kind === 'unavailable') {
    return <section aria-label="Impara Mentat" className="card learn">{heading}<p className="learn-lede">{learnerError('configuration_error')}</p></section>;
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
      const receipt = await client.createLearnMentatProject({ commandId: command.commandId, scorePredictions: true, ...(withoutCommit ? { url: command.url, ref: command.ref } : {}) });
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

  return <section aria-label="Impara Mentat" className="card learn">
    {heading}
    <form className="learn-form" onSubmit={(event) => void create(event)}>
      {withoutCommit ? (
        <>
          <p className="learn-lede">Questa build non indica un commit: scegli il repository e il riferimento da studiare{status.proposedRef ? ` (proposto il tag della versione ${status.version})` : ''}.</p>
          <div className="field-row">
            <Field id="learn-mentat-url" label="URL del repository">
              <input id="learn-mentat-url" data-testid="learn-mentat-url" value={url ?? status.repositoryUrl} onChange={(event) => setUrl(event.currentTarget.value)} maxLength={2048} required disabled={busy} />
            </Field>
            <Field id="learn-mentat-ref" label="Branch, tag o commit">
              <input id="learn-mentat-ref" data-testid="learn-mentat-ref" value={ref ?? status.proposedRef ?? ''} onChange={(event) => setRef(event.currentTarget.value)} maxLength={1024} required disabled={busy} />
            </Field>
          </div>
        </>
      ) : (
        <p className="learn-lede">Studia il codice della versione di Mentat installata qui, con il Tutor che cita i file.</p>
      )}
      <p className="learn-disclosure"><Icon name="lock" /><span>Il contenuto verrà inviato a: {disclosureText}.{!remote && ' La cartella locale è privata e non viene inviata nel livello Contenuti.'}</span></p>
      <div className="learn-row">
        {!withoutCommit && (
          <span className="learn-chips">
            <Badge>{`versione ${status.version}`}</Badge>
            <code className="learn-commit">commit {status.commit?.slice(0, 12)}</code>
          </span>
        )}
        <button type="submit" data-testid="learn-mentat-create" disabled={busy || !disclosuresReady} aria-busy={busy}>Impara Mentat</button>
      </div>
    </form>
  </section>;
}

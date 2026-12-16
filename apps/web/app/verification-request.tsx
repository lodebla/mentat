'use client';

import { useState, type FormEvent } from 'react';
import type { MentatClient } from '@mentat/sdk';
import { Feedback, failed, ok, type Notice } from './settings-kit';
import { Field } from './ui';

export function VerificationRequest({ client, initialEmail = '' }: { client: MentatClient; initialEmail?: string }) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  async function resend(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const email = String(new FormData(event.currentTarget).get('email')).trim();
    setBusy(true);
    setNotice(null);
    try {
      await client.requestEmailVerification({ email });
      setNotice(ok('Se l’indirizzo è ancora da verificare, riceverai un nuovo link. Usa l’ultima email entro 30 minuti.'));
    } catch {
      setNotice(failed('Invio non riuscito. Controlla l’indirizzo e riprova tra poco.'));
    } finally {
      setBusy(false);
    }
  }

  return <form method="post" onSubmit={resend}>
    <Field id="verification-email" label="Email da verificare">
      <input id="verification-email" type="email" name="email" autoComplete="email" defaultValue={initialEmail} required maxLength={254} />
    </Field>
    <button type="submit" className="secondary" disabled={busy} aria-busy={busy}>Invia un nuovo link</button>
    <Feedback notice={notice} />
  </form>;
}

'use client';

import { useContext, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { ArtifactReportReason } from '@mentat/contract';
import { MentatClient, newCommandId } from '@mentat/sdk';
import { ArtifactsReadOnly } from './artifact-read-only';

export function useArtifactDisplayOutcome(projectId: string | undefined, artifactId: string, version: number | undefined, outcome: 'displayed' | 'browser_failure' | undefined, sessionId?: string) {
  const readOnly = useContext(ArtifactsReadOnly);
  const client = useMemo(() => new MentatClient(), []);
  const last = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (readOnly || !projectId || version === undefined || !outcome) return;
    const key = `${projectId}:${sessionId ?? ''}:${artifactId}:${version}:${outcome}`;
    if (last.current === key) return;
    last.current = key;
    void client.recordArtifactInteraction(projectId, { commandId: newCommandId(), artifactId, version, kind: outcome, ...(sessionId ? { sessionId } : {}) })
      .catch(() => { if (last.current === key) last.current = undefined; });
  }, [artifactId, client, outcome, projectId, readOnly, sessionId, version]);
}

export function ArtifactReport({ artifactId, version, projectId }: { artifactId: string; version: number | undefined; projectId: string | undefined }) {
  const readOnly = useContext(ArtifactsReadOnly);
  const client = useMemo(() => new MentatClient(), []);
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<ArtifactReportReason>('wrong');
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState('');
  const pending = useRef<{ key: string; commandId: string } | undefined>(undefined);
  if (readOnly || !projectId || version === undefined) return null;
  const send = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const key = JSON.stringify([reason, text]);
    if (pending.current?.key !== key) pending.current = { key, commandId: newCommandId() };
    setSending(true);
    setMessage('');
    try {
      const receipt = await client.recordArtifactInteraction(projectId, { commandId: pending.current.commandId, artifactId,
        version, kind: 'report', value: { reason, ...(text.trim() ? { text: text.trim() } : {}) } });
      setMessage(receipt.message ?? '');
      setOpen(false);
    } catch {
      setMessage('La segnalazione non è stata confermata. Riprova.');
    } finally { setSending(false); }
  };
  if (message && !open) return <p role="status">{message}</p>;
  if (!open) return <button type="button" className="ghost small artifact-report-open" data-testid={`artifact-report-open-${artifactId}`} onClick={() => setOpen(true)}>Segnala</button>;
  return <form className="artifact-report" onSubmit={send} aria-label="Segnala un artefatto">
    <label>Motivo <select data-testid={`artifact-report-reason-${artifactId}`} value={reason} onChange={(event) => setReason(event.target.value === 'wrong' ? 'wrong' : 'not_working')}>
      <option value="wrong">È sbagliato</option><option value="not_working">Non funziona</option>
    </select></label>
    <label>Nota facoltativa <textarea data-testid={`artifact-report-note-${artifactId}`} value={text} onChange={(event) => setText(event.target.value)} maxLength={2000} /></label>
    <div className="actions">
      <button type="submit" data-testid={`artifact-report-send-${artifactId}`} disabled={sending} aria-busy={sending}>Invia segnalazione</button>
      <button type="button" className="ghost" data-testid={`artifact-report-cancel-${artifactId}`} disabled={sending} onClick={() => { setOpen(false); setMessage(''); }}>Annulla</button>
    </div>
    {message && <p role="alert">{message}</p>}
  </form>;
}

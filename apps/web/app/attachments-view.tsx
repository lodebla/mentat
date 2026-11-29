'use client';

import { useRef, useState } from 'react';
import type { AttachmentArchiveImpact, ProjectSnapshot, ProviderDisclosure } from '@mentat/contract';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';

const statusLabels = { active: 'attivo', archived: 'archiviato', deleted: 'cancellato' } as const;

/** Effective recipients of learner content, shared by local repository imports and attachments. */
export function providerRecipients(disclosures: readonly ProviderDisclosure[]): string {
  return disclosures.length ? disclosures.map((provider) => `${provider.provider} (${provider.role})`).join(', ') : 'nessun provider configurato';
}

const dateFormat = new Intl.DateTimeFormat('it-IT', { dateStyle: 'short' });

/**
 * The project «Allegati» view: every accepted attachment with its stable path and lifecycle state. An active file is archived after the
 * warning of what that does; an archived one is restored while the window lasts. The state changes only when the server's fact arrives.
 */
export function AttachmentsView({ snapshot, client }: { snapshot: ProjectSnapshot; client: MentatClient }) {
  const attachments = snapshot.attachments ?? [];
  const [confirming, setConfirming] = useState<{ attachmentId: string; impact: AttachmentArchiveImpact } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  // A retry of an uncertain outcome reuses the command, so the archiving or the restore is applied once.
  const commands = useRef(new Map<string, string>());
  const commandFor = (key: string) => { const known = commands.current.get(key); if (known) return known; const created = newCommandId(); commands.current.set(key, created); return created; };

  async function review(attachmentId: string) {
    if (busy) return;
    setBusy(true); setMessage('');
    try { setConfirming({ attachmentId, impact: await client.getAttachmentArchiveImpact(snapshot.projectId, attachmentId) }); }
    catch { setMessage('Non riesco a leggere le conseguenze dell’archiviazione. Riprova.'); }
    finally { setBusy(false); }
  }
  async function run(key: string, command: (commandId: string) => Promise<unknown>, failure: string) {
    if (busy) return;
    setBusy(true); setMessage('');
    try { await command(commandFor(key)); commands.current.delete(key); setConfirming(null); }
    catch (error) {
      if (error instanceof MentatApiError && error.status < 500) { commands.current.delete(key); setMessage(error.message); }
      else setMessage(failure);
    } finally { setBusy(false); }
  }

  return <section aria-label="Allegati">
    <h3>Allegati</h3>
    {attachments.length === 0 ? <p>Nessun allegato in questo progetto.</p> : <ul>
      {attachments.map((attachment) => <li key={attachment.attachmentId} data-testid={`attachment-${attachment.attachmentId}`}>
        {attachment.contentUrl ? <a href={attachment.contentUrl} download={attachment.name} data-testid={`attachment-download-${attachment.attachmentId}`}>{attachment.name}</a> : attachment.name}
        {' '}— {attachment.logicalPath} · {statusLabels[attachment.status]} · {attachment.byteSize} byte
        {attachment.status === 'deleted' && attachment.deletedAt && <> · cancellato il {dateFormat.format(new Date(attachment.deletedAt))}, il contenuto non c’è più</>}
        {attachment.status === 'archived' && attachment.restorableUntil && <> · ripristinabile fino al {dateFormat.format(new Date(attachment.restorableUntil))}</>}
        {attachment.status === 'active' && confirming?.attachmentId !== attachment.attachmentId && <> <button type="button" data-testid={`attachment-archive-${attachment.attachmentId}`} disabled={busy} onClick={() => void review(attachment.attachmentId)}>Archivia {attachment.name}</button></>}
        {attachment.status === 'archived' && attachment.restorableUntil && <> <button type="button" data-testid={`attachment-restore-${attachment.attachmentId}`} disabled={busy}
          onClick={() => void run(`restore:${attachment.attachmentId}`, (commandId) => client.restoreAttachment(snapshot.projectId, { commandId, attachmentId: attachment.attachmentId }), 'Ripristino non inviato. Riprova.')}>Ripristina {attachment.name}</button></>}
        {confirming?.attachmentId === attachment.attachmentId && <div role="group" aria-label={`Archiviare ${attachment.name}`} data-testid="attachment-archive-notice">
          <p>{confirming.impact.notice}</p>
          <button type="button" data-testid={`attachment-archive-confirm-${attachment.attachmentId}`} disabled={busy} onClick={() => void run(`archive:${attachment.attachmentId}`, (commandId) => client.archiveAttachment(snapshot.projectId, { commandId, attachmentId: attachment.attachmentId }), 'Archiviazione non inviata. Riprova.')}>Conferma archiviazione</button>
          <button type="button" data-testid={`attachment-archive-cancel-${attachment.attachmentId}`} disabled={busy} onClick={() => setConfirming(null)}>Annulla</button>
        </div>}
      </li>)}
    </ul>}
    {message && <p role="alert" data-testid="attachment-message">{message}</p>}
  </section>;
}

'use client';

import { useRef, useState } from 'react';
import { PROVIDER_ROLE_NAMES, type AttachmentArchiveImpact, type ProjectSnapshot, type ProviderDisclosure } from '@mentat/contract';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';
import { Icon } from './icons';

const statusLabels = { active: 'attivo', archived: 'archiviato', deleted: 'cancellato' } as const;

/** Effective recipients of learner content, shared by local repository imports and attachments. */
export function providerRecipients(disclosures: readonly ProviderDisclosure[]): string {
  return disclosures.length ? disclosures.map((provider) => `${provider.provider} (${PROVIDER_ROLE_NAMES[provider.role]})`).join(', ') : 'nessun provider configurato';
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

  return <section className="attachments-view" aria-label="Allegati">
    <h3><Icon name="archive" />Allegati</h3>
    {attachments.length === 0 ? <p className="muted">Nessun allegato in questo progetto.</p> : <ul className="list-rows attachments-list">
      {attachments.map((attachment) => <li key={attachment.attachmentId} data-testid={`attachment-${attachment.attachmentId}`} data-status={attachment.status}>
        <div className="row-main">
          <span className="row-title">{attachment.contentUrl ? <a href={attachment.contentUrl} download={attachment.name} data-testid={`attachment-download-${attachment.attachmentId}`}>{attachment.name}</a> : attachment.name}</span>
          <span className="row-meta">
            {' '}— {attachment.logicalPath} · {statusLabels[attachment.status]} · {attachment.byteSize} byte
            {attachment.status === 'deleted' && attachment.deletedAt && <> · cancellato il {dateFormat.format(new Date(attachment.deletedAt))}, il contenuto non c’è più</>}
            {attachment.status === 'archived' && attachment.restorableUntil && <> · ripristinabile fino al {dateFormat.format(new Date(attachment.restorableUntil))}</>}
          </span>
        </div>
        {attachment.status === 'active' && confirming?.attachmentId !== attachment.attachmentId && <div className="row-actions"> <button type="button" className="ghost small" data-testid={`attachment-archive-${attachment.attachmentId}`} disabled={busy} onClick={() => void review(attachment.attachmentId)}>Archivia {attachment.name}</button></div>}
        {attachment.status === 'archived' && attachment.restorableUntil && <div className="row-actions"> <button type="button" className="small" data-testid={`attachment-restore-${attachment.attachmentId}`} disabled={busy}
          onClick={() => void run(`restore:${attachment.attachmentId}`, (commandId) => client.restoreAttachment(snapshot.projectId, { commandId, attachmentId: attachment.attachmentId }), 'Ripristino non inviato. Riprova.')}>Ripristina {attachment.name}</button></div>}
        {confirming?.attachmentId === attachment.attachmentId && <div className="attachment-archive-notice" role="group" aria-label={`Archiviare ${attachment.name}`} data-testid="attachment-archive-notice">
          <p>{confirming.impact.notice}</p>
          <div className="actions">
            <button type="button" className="danger" data-testid={`attachment-archive-confirm-${attachment.attachmentId}`} disabled={busy} aria-busy={busy} onClick={() => void run(`archive:${attachment.attachmentId}`, (commandId) => client.archiveAttachment(snapshot.projectId, { commandId, attachmentId: attachment.attachmentId }), 'Archiviazione non inviata. Riprova.')}>Conferma archiviazione</button>
            <button type="button" className="ghost" data-testid={`attachment-archive-cancel-${attachment.attachmentId}`} disabled={busy} onClick={() => setConfirming(null)}>Annulla</button>
          </div>
        </div>}
      </li>)}
    </ul>}
    {message && <p role="alert" data-testid="attachment-message">{message}</p>}
  </section>;
}

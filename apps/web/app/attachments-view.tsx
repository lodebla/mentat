import type { ProjectSnapshot, ProviderDisclosure } from '@mentat/contract';

const statusLabels = { active: 'attivo', archived: 'archiviato', deleted: 'cancellato' } as const;

/** Effective recipients of learner content, shared by local repository imports and attachments. */
export function providerRecipients(disclosures: readonly ProviderDisclosure[]): string {
  return disclosures.length ? disclosures.map((provider) => `${provider.provider} (${provider.role})`).join(', ') : 'nessun provider configurato';
}

/** The project «Allegati» view: every accepted attachment with its stable path and lifecycle state. */
export function AttachmentsView({ snapshot }: { snapshot: ProjectSnapshot }) {
  const attachments = snapshot.attachments ?? [];
  return <section aria-label="Allegati">
    <h3>Allegati</h3>
    {attachments.length === 0 ? <p>Nessun allegato in questo progetto.</p> : <ul>
      {attachments.map((attachment) => <li key={attachment.attachmentId}>
        {attachment.contentUrl ? <a href={attachment.contentUrl} download={attachment.name}>{attachment.name}</a> : attachment.name}
        {' '}— {attachment.logicalPath} · {statusLabels[attachment.status]} · {attachment.byteSize} byte
      </li>)}
    </ul>}
  </section>;
}

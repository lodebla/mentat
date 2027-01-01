import type { SendPreparationMessageRequest, SendTutorMessageRequest } from '@mentat/contract';
import type { UnsentMessage } from './tutor-drafts';
import { Icon } from './icons';

export function UnsentMessages<C extends SendPreparationMessageRequest & Pick<SendTutorMessageRequest, 'attachments'>>({ messages, pending, onRetry, recovery }: {
  recovery?: { disabled: boolean; restore: (entry: UnsentMessage<C>) => void };
  messages: readonly UnsentMessage<C>[]; pending: boolean; onRetry: (entry: UnsentMessage<C>) => void;
}) {
  if (!messages.length) return null;
  return <ul className="tutor-unsent" aria-label="Messaggi non inviati">{messages.map((entry) => {
    const { command } = entry;
    return <li key={command.commandId}>
      <span style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{command.text}
        {entry.questionClosed && <small> · Domanda chiusa. {recovery?.disabled && 'Libera il campo per recuperare il testo.'}</small>}
        {command.attachments && <small> · {command.attachments.map((file) => file.name).join(', ')}</small>}
      </span>
      {entry.questionClosed && recovery
        ? <button type="button" className="small" disabled={pending || recovery.disabled} onClick={() => recovery.restore(entry)}>Recupera testo</button>
        : <button type="button" className="small" data-testid={`tutor-resend-${command.commandId}`} aria-label={`Reinvia il messaggio: ${command.text}`} disabled={pending} onClick={() => onRetry(entry)}><Icon name="repeat" />Reinvia</button>}
    </li>;
  })}</ul>;
}

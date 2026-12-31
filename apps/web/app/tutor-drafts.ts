import { createContext } from 'react';
import type { SendPreparationMessageRequest, SendTutorMessageRequest } from '@mentat/contract';
import { MentatApiError, newCommandId } from '@mentat/sdk';
import { draftKeys } from './draft-keys';

// Both kinds of message have a command id, activation version and text. A study message also carries its session, reply and files.
type Message = SendPreparationMessageRequest;
export interface UnsentMessage<C extends Message> { command: C; retryable: boolean }
interface DraftState<C extends Message> { text: string; unsent: readonly UnsentMessage<C>[]; sending: number }

function readText(key: string, legacyKey?: string): string {
  try {
    const text = sessionStorage.getItem(key);
    if (text !== null || !legacyKey) return text ?? '';
    const legacy = sessionStorage.getItem(legacyKey);
    if (legacy === null) return '';
    sessionStorage.setItem(key, legacy);
    sessionStorage.removeItem(legacyKey);
    return legacy;
  } catch { return ''; }
}

function saveText(key: string, text: string) {
  try {
    if (text) sessionStorage.setItem(key, text);
    else sessionStorage.removeItem(key);
  } catch { /* Storage unavailable: keep the draft in this page only. */ }
}

/** A delivery belongs to this draft even if its composer has since moved to another node or unmounted. Only text survives a reload. */
class Draft<C extends Message> {
  private state: DraftState<C>;
  private readonly listeners = new Set<() => void>();
  private readonly uncertain = new Map<string, C>();
  private closed = false;

  private readonly key: string;

  constructor(key: string, legacyKey?: string) {
    this.key = key;
    this.state = { text: readText(key, legacyKey), unsent: [], sending: 0 };
  }

  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private update(next: DraftState<C>) {
    if (this.closed) return;
    if (next.text !== this.state.text) saveText(this.key, next.text);
    this.state = next;
    for (const listener of this.listeners) listener();
  }

  edit(text: string) { this.update({ ...this.state, text }); }
  close() { this.closed = true; }

  previous(matches: (command: C) => boolean): C | undefined {
    for (const command of this.uncertain.values()) if (matches(command)) return command;
    return undefined;
  }

  async deliver(command: C, source: 'composer' | 'separate' | UnsentMessage<C>, send: (command: C) => Promise<unknown>) {
    const { text, unsent, sending } = this.state;
    const id = typeof source === 'string' ? command.commandId : source.command.commandId;
    this.update({ text: source === 'composer' && text === command.text ? '' : text,
      unsent: unsent.length ? unsent.filter((entry) => entry.command.commandId !== id) : unsent, sending: sending + 1 });
    try {
      await send(command);
      this.uncertain.delete(id);
      this.update({ ...this.state, sending: this.state.sending - 1 });
    } catch (error) {
      const retryable = !(error instanceof MentatApiError) || error.status >= 500;
      if (retryable) this.uncertain.set(command.commandId, command);
      else this.uncertain.delete(id);
      const current = this.state;
      const restore = source === 'composer' && (!current.text || current.text === command.text);
      const listed = current.unsent.some((entry) => entry.command.commandId === command.commandId);
      this.update({ text: restore ? command.text : current.text, sending: current.sending - 1,
        unsent: restore || listed ? current.unsent : [...current.unsent, { command, retryable }] });
      throw error;
    }
  }
}

/** A lost receipt may hide a commit: replay that exact command. Only a definitive refusal permits a new command on return. */
export function retryMessage<C extends Message>(entry: UnsentMessage<C>, expectedActivationVersion: number): C {
  return entry.retryable ? entry.command : { ...entry.command, commandId: newCommandId(), expectedActivationVersion };
}

const preparationKey = (projectId: string) => `mentat-preparation-draft:${projectId}`;

/** The dashboard owns the drafts for its lifetime, not a process-wide cache. Preparation starts before there is a session id. */
export class TutorDrafts {
  private readonly preparations = new Map<string, Draft<SendPreparationMessageRequest>>();
  private readonly chats = new Map<string, Draft<SendTutorMessageRequest>>();

  preparation(projectId: string) {
    const key = preparationKey(projectId);
    let draft = this.preparations.get(key);
    if (!draft) {
      draft = new Draft<SendPreparationMessageRequest>(key);
      this.preparations.set(key, draft);
    }
    return draft;
  }

  closePreparation(projectId: string) {
    const key = preparationKey(projectId);
    this.preparations.get(key)?.close();
    this.preparations.delete(key);
    saveText(key, '');
  }

  study(sessionId: string, nodeId: string) {
    const { key, legacyKey } = draftKeys(sessionId, nodeId);
    let draft = this.chats.get(key);
    if (!draft) {
      draft = new Draft<SendTutorMessageRequest>(key, legacyKey);
      this.chats.set(key, draft);
    }
    return draft;
  }
}

export const TutorDraftContext = createContext<TutorDrafts | null>(null);

import { createContext } from 'react';
import type { SendPreparationMessageRequest, SendTutorMessageRequest } from '@mentat/contract';
import { MentatApiError, newCommandId } from '@mentat/sdk';
import { draftKeys } from './draft-keys';

// Both kinds of message have a command id, activation version and text. A study message also carries its session, reply and files.
type Message = SendPreparationMessageRequest & Pick<SendTutorMessageRequest, 'replyToEntryId'>;
export interface UnsentMessage<C extends Message> { command: C; retryable: boolean; questionClosed?: true }

export function questionClosed(error: unknown) {
  return error instanceof MentatApiError && error.details !== null && 'conflictType' in error.details && error.details.conflictType === 'question_not_open';
}

type Content = Pick<Message, 'text' | 'replyToEntryId'>;
interface DraftState<C extends Message> extends Content { unsent: readonly UnsentMessage<C>[]; sending: number }
type StorageKey = string | ReturnType<typeof draftKeys>;

function readContent(keys: StorageKey): Content {
  try {
    if (typeof keys === 'string') return { text: sessionStorage.getItem(keys) ?? '' };
    const stored = sessionStorage.getItem(keys.key);
    if (stored !== null) {
      const { text, replyToEntryId } = JSON.parse(stored) as Content;
      if (typeof text !== 'string' || (replyToEntryId !== undefined && typeof replyToEntryId !== 'string')) return { text: '' };
      return { text, replyToEntryId };
    }
    for (const key of [keys.previousKey, keys.legacyKey]) {
      const text = sessionStorage.getItem(key);
      if (text === null) continue;
      sessionStorage.setItem(keys.key, JSON.stringify({ text }));
      sessionStorage.removeItem(key);
      return { text };
    }
  } catch { /* Corrupt or unavailable tab storage. */ }
  return { text: '' };
}

function saveContent(keys: StorageKey, { text, replyToEntryId }: Content) {
  try {
    const key = typeof keys === 'string' ? keys : keys.key;
    if (!text) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, typeof keys === 'string' ? text : JSON.stringify({ text, replyToEntryId }));
  } catch { /* Storage unavailable: keep the draft in this page only. */ }
}

function sameContent(left: Content, right: Content) {
  return left.text === right.text && left.replyToEntryId === right.replyToEntryId;
}

/** A delivery belongs to this draft even after a move. Only text and the selected question's id survive a reload. */
class Draft<C extends Message> {
  private state: DraftState<C>;
  private readonly listeners = new Set<() => void>();
  private readonly uncertain = new Map<string, C>();
  private closed = false;

  private readonly keys: StorageKey;

  constructor(keys: StorageKey) {
    this.keys = keys;
    this.state = { ...readContent(keys), unsent: [], sending: 0 };
  }

  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private update(next: DraftState<C>) {
    if (this.closed) return;
    if (!sameContent(this.state, next)) saveContent(this.keys, next);
    this.state = next;
    for (const listener of this.listeners) listener();
  }

  edit(text: string) { this.update({ ...this.state, text }); }
  cite(replyToEntryId?: string) { this.update({ ...this.state, replyToEntryId }); }
  recover(entry: UnsentMessage<C>) {
    const { text, replyToEntryId, unsent } = this.state;
    if (!entry.questionClosed || text || replyToEntryId || !unsent.includes(entry)) return;
    this.update({ ...this.state, text: entry.command.text, replyToEntryId: entry.command.replyToEntryId,
      unsent: unsent.filter((item) => item !== entry) });
  }
  close() { this.closed = true; }

  previous(matches: (command: C) => boolean): C | undefined {
    for (const command of this.uncertain.values()) if (matches(command)) return command;
    return undefined;
  }

  async deliver(command: C, source: 'composer' | 'separate' | UnsentMessage<C>, send: (command: C) => Promise<unknown>) {
    const { unsent, sending } = this.state;
    const take = source === 'composer' && sameContent(this.state, command);
    const id = typeof source === 'string' ? command.commandId : source.command.commandId;
    this.update({ ...(take ? { text: '' } : this.state),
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
      const restore = source === 'composer' && ((!current.text && !current.replyToEntryId) || sameContent(current, command));
      const listed = current.unsent.some((entry) => entry.command.commandId === command.commandId);
      this.update({ ...(restore ? { text: command.text, replyToEntryId: command.replyToEntryId } : current), sending: current.sending - 1,
        unsent: restore || listed ? current.unsent : [...current.unsent, { command, retryable, ...(questionClosed(error) ? { questionClosed: true } : {}) }] });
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
    saveContent(key, { text: '' });
  }

  study(sessionId: string, nodeId: string) {
    const keys = draftKeys(sessionId, nodeId);
    let draft = this.chats.get(keys.key);
    if (!draft) {
      draft = new Draft<SendTutorMessageRequest>(keys);
      this.chats.set(keys.key, draft);
    }
    return draft;
  }
}

export const TutorDraftContext = createContext<TutorDrafts | null>(null);

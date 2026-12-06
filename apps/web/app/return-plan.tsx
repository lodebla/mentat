'use client';

import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type RefObject } from 'react';
import type { ReminderChannel, ReminderPreferencesView, ReturnPlanView, SaveReturnPlanRequest } from '@mentat/contract';
import { returnPlanSentence } from '@mentat/engine';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';
import { browserTimeZone, channelLabels } from './reminder-settings';
import { Badge, Card } from './ui';

/** The two clickable examples: they fill the field, never save it. */
export const RETURN_PLAN_EXAMPLES = ['apro il computer al mattino', 'finisco di cenare'] as const;

const MAX_LENGTH = 200;

/** How long the study session waits to know whether the box is due before the Tutor starts anyway. */
const RETURN_PLAN_CHECK_TIMEOUT_MS = 5_000;

/**
 * One commandId per choice still unconfirmed: a retry after a lost answer reuses it, so the server applies the choice once; a definite
 * answer (confirmed or refused) frees it.
 */
function usePendingCommand() {
  const pending = useRef<{ readonly key: string; readonly commandId: string } | null>(null);
  return useRef({
    commandId(key: string): string {
      const commandId = pending.current?.key === key ? pending.current.commandId : newCommandId();
      pending.current = { key, commandId };
      return commandId;
    },
    settle(error?: unknown): void {
      if (error === undefined || error instanceof MentatApiError) pending.current = null;
    },
  }).current;
}

/** The refusal in the interface's language: the server's messages are for API clients. */
function failure(error: unknown, fallback: string): string {
  if (!(error instanceof MentatApiError)) return fallback;
  switch (error.code) {
    case 'invalid_request':
      return `Scrivi il piano in 1–${MAX_LENGTH} caratteri, senza caratteri di controllo.`;
    case 'channel_unavailable':
      return 'Il canale scelto per il promemoria non è più disponibile: niente è stato salvato.';
    case 'command_id_reused':
      return 'Questa richiesta era già stata usata per un piano diverso: niente è cambiato, premi di nuovo per inviarla.';
    case 'account_deactivated':
      return 'Questo account è disattivato.';
    case 'password_change_required':
      return 'Scegli una nuova password prima di continuare.';
    default:
      return fallback;
  }
}

/**
 * The sentence «Quando ___, faccio le review» with the learner's completion in place of the blank. Every place that writes the plan
 * uses this field, so the notice that the sentence goes into the reminders (push and email, also on a locked screen) is said once here.
 */
function PlanField({ id, value, disabled, onChange, inputRef }: {
  id: string;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
  inputRef?: RefObject<HTMLInputElement | null>;
}) {
  return (
    <p>
      <label htmlFor={id}>Quando ___, faccio le review</label>
      <br />
      <span aria-hidden="true">Quando </span>
      <input id={id} data-testid="return-plan-field" ref={inputRef} type="text" value={value} maxLength={MAX_LENGTH} disabled={disabled} autoComplete="off"
        aria-describedby={`${id}-hint ${id}-reminders`} onChange={(event) => onChange(event.target.value)} />
      <span aria-hidden="true">, faccio le review</span>
      <br />
      <small id={`${id}-hint`}>Completa la frase con un momento concreto della tua giornata.</small>
      <br />
      <small id={`${id}-reminders`}>Questa frase comparirà nei promemoria, anche a schermo bloccato.</small>
    </p>
  );
}

type GateStatus = 'checking' | 'due' | 'answered' | 'clear';

/** Whether the «se… allora» box belongs to the study session on screen, and whether the Tutor's first turn waits for it. */
export interface ReturnPlanGate {
  readonly status: GateStatus | null;
  /** The Tutor starts only once the box is known not to be due, or the learner chose «Salva» or «Non ora». */
  readonly holdTutor: boolean;
  readonly answer: () => void;
}

/**
 * The box's place at the start of a study session. When the session opens, the server says whether the question is due; if it is, the
 * box is shown, its one presentation recorded, and the Tutor's first turn waits for «Salva» or «Non ora». A learner who leaves without
 * choosing finds no box anywhere afterwards (another session, project, tab or a reload): the next session starts with the Tutor. When
 * the server cannot be read, the Tutor starts: the plan is never imposed.
 */
export function useReturnPlanGate(client: MentatClient, sessionId: string | null): ReturnPlanGate {
  const [state, setState] = useState<{ readonly sessionId: string; readonly status: GateStatus } | null>(null);
  const stateSession = state?.sessionId ?? null;
  const stateStatus = state?.status ?? null;
  useEffect(() => {
    // A session after the first one seen here: the box was shown or answered there, or was not due.
    if (sessionId !== null && stateSession !== sessionId) setState({ sessionId, status: stateSession === null ? 'checking' : 'clear' });
  }, [sessionId, stateSession]);
  useEffect(() => {
    if (stateStatus !== 'checking' || stateSession === null) return;
    let live = true;
    const settle = (status: GateStatus) => setState((previous) => (previous?.sessionId === stateSession && previous.status === 'checking' ? { sessionId: stateSession, status } : previous));
    client.getReturnPlan().then((view) => {
      if (!live) return;
      settle(view.prompt ? 'due' : 'clear');
      if (view.prompt) void client.presentReturnPlan({ commandId: newCommandId() }).catch(() => undefined);
    }, () => { if (live) settle('clear'); });
    // A read that hangs does not hold the Tutor: after a short wait the session goes on without the box, and the late answer is ignored.
    const timeout = setTimeout(() => { if (live) settle('clear'); }, RETURN_PLAN_CHECK_TIMEOUT_MS);
    return () => { live = false; clearTimeout(timeout); };
  }, [client, stateSession, stateStatus]);
  const status = sessionId !== null && stateSession === sessionId ? stateStatus : null;
  const answer = useCallback(() => setState((previous) => (previous ? { ...previous, status: 'answered' } : previous)), []);
  return { status, holdTutor: sessionId !== null && status !== 'answered' && status !== 'clear', answer };
}

/**
 * V10, the «se… allora» box at the start of the learner's first study session: the field «Quando ___, faccio le review», two examples
 * that fill it, the optional «Ricordamelo alle [ora]» (off by default, one available channel), «Salva» and «Non ora». It is shown once,
 * when the gate finds the question due, and the Tutor's first turn waits for the choice. Nothing written in the chat becomes the plan.
 */
export function ReturnPlanPrompt({ client, gate }: { client: MentatClient; gate: ReturnPlanGate }) {
  const fieldId = useId();
  const field = useRef<HTMLInputElement>(null);
  const [preferences, setPreferences] = useState<ReminderPreferencesView | null>(null);
  const [text, setText] = useState('');
  const [remind, setRemind] = useState(false);
  const [localTime, setLocalTime] = useState('09:00');
  const [channel, setChannel] = useState<ReminderChannel | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const pending = usePendingCommand();
  const prompt = gate.status === 'due';
  const { answer } = gate;

  // Another tab or browser may answer meanwhile: when the page turns visible again, its choice stands and the Tutor starts.
  useEffect(() => {
    if (!prompt) return;
    const visible = () => {
      if (document.visibilityState !== 'visible') return;
      void client.getReturnPlan().then((view: ReturnPlanView) => {
        if (view.decision === null) return;
        answer();
        setMessage('La scelta era già stata fatta in un’altra scheda: il piano si cambia da «Oggi» o da Account.');
      }).catch(() => undefined);
    };
    document.addEventListener('visibilitychange', visible);
    return () => document.removeEventListener('visibilitychange', visible);
  }, [answer, client, prompt]);
  useEffect(() => {
    if (!prompt || preferences) return;
    let active = true;
    client.getReminderPreferences()
      .then((value) => {
        if (!active) return;
        setPreferences(value);
        setChannel(value.availableChannels[0] ?? null);
        if (value.localTime) setLocalTime(value.localTime);
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [client, preferences, prompt]);

  if (gate.status !== 'due' && gate.status !== 'answered') return null;
  const done = gate.status === 'answered';
  const available = preferences?.availableChannels ?? [];

  function fillExample(example: string) {
    setText(example);
    setMessage(`Esempio inserito nel campo: «${returnPlanSentence(example)}». Puoi modificarlo, poi premi Salva.`);
    field.current?.focus();
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const plan = text.trim();
    if (!plan) {
      setMessage('Scrivi quando farai le review, oppure scegli «Non ora».');
      field.current?.focus();
      return;
    }
    if (remind && (!channel || !available.includes(channel))) {
      setMessage('Scegli un canale disponibile per il promemoria, oppure togli «Ricordamelo alle».');
      return;
    }
    const input: Omit<SaveReturnPlanRequest, 'commandId'> = remind && channel
      ? { text: plan, reminder: { enabled: true, channel, localTime, timeZone: browserTimeZone() } }
      : { text: plan };
    setBusy(true);
    setMessage('');
    try {
      await client.saveReturnPlan({ commandId: pending.commandId(`save:${JSON.stringify(input)}`), ...input });
      pending.settle();
      answer();
      setMessage(`Piano salvato: «${returnPlanSentence(plan)}».${remind && channel ? ` Promemoria attivo alle ${localTime} via ${channelLabels[channel].toLowerCase()}.` : ''} Puoi cambiarlo da «Oggi» o da Account.`);
    } catch (error) {
      pending.settle(error);
      setMessage(failure(error, 'Piano non salvato: controlla la connessione e premi di nuovo Salva.'));
    } finally {
      setBusy(false);
    }
  }

  async function decline() {
    setBusy(true);
    setMessage('');
    try {
      await client.declineReturnPlan({ commandId: pending.commandId('decline') });
      pending.settle();
      answer();
      setMessage('Va bene, non te lo chiederò più. Se cambi idea puoi impostare il piano da Account.');
    } catch (error) {
      pending.settle(error);
      if (error instanceof MentatApiError && error.code === 'conflict') {
        // Another tab or browser chose first: its choice stands.
        answer();
        setMessage('La scelta era già stata fatta in un’altra scheda: il piano si cambia da «Oggi» o da Account.');
      } else {
        setMessage(failure(error, 'Scelta non confermata: controlla la connessione e premi di nuovo Non ora.'));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby={`${fieldId}-title`} data-testid="return-plan-prompt">
      <h3 id={`${fieldId}-title`}>Il tuo piano per le review</h3>
      {!done && (
        <form onSubmit={(event) => void save(event)}>
          <p>Fra qualche giorno ti proporrò dei ripassi brevi su quello che impari. Quando li farai?</p>
          <PlanField id={fieldId} value={text} disabled={busy} onChange={setText} inputRef={field} />
          <p role="group" aria-label="Esempi">
            Esempi:{' '}
            {RETURN_PLAN_EXAMPLES.map((example, index) => (
              <button key={example} type="button" data-testid={`return-plan-example-${index}`} disabled={busy} aria-label={`Usa l’esempio «${example}»`} onClick={() => fillExample(example)}>
                {example}
              </button>
            ))}
          </p>
          <p>
            <label>
              <input type="checkbox" data-testid="return-plan-remind" checked={remind} disabled={busy || available.length === 0} onChange={(event) => setRemind(event.target.checked)} />
              Ricordamelo alle
            </label>{' '}
            <input id={`${fieldId}-time`} data-testid="return-plan-time" type="time" value={localTime} required disabled={busy || !remind} aria-label="Ora del promemoria"
              onChange={(event) => setLocalTime(event.target.value)} />
          </p>
          {preferences && available.length === 0 && (
            <p>Il promemoria non è disponibile: l’istanza non offre email o notifiche push al tuo account.</p>
          )}
          {remind && (
            <fieldset disabled={busy}>
              <legend>Canale del promemoria</legend>
              {(['email', 'push'] as const).map((option) => (
                <label key={option}>
                  <input type="radio" data-testid={`return-plan-channel-${option}`} name={`${fieldId}-channel`} value={option} checked={channel === option} disabled={!available.includes(option)}
                    onChange={() => setChannel(option)} />
                  {channelLabels[option]}{available.includes(option) ? '' : ' (non disponibile)'}
                </label>
              ))}
            </fieldset>
          )}
          <p>
            <button type="submit" data-testid="return-plan-save" disabled={busy}>Salva</button>{' '}
            <button type="button" data-testid="return-plan-decline" disabled={busy} onClick={() => void decline()}>Non ora</button>
          </p>
        </form>
      )}
      <p role="status" aria-live="polite" data-testid="return-plan-status">{message}</p>
    </section>
  );
}

/**
 * The plan's editor outside the box («Modifica» in «Oggi», the settings): the same field and command, the reminder left as it is.
 * Saving replaces the plan for every later reminder; nothing already sent changes.
 */
export function ReturnPlanEditor({ client, initial, submitLabel, onSaved, onCancel }: {
  client: MentatClient;
  initial: string;
  submitLabel: string;
  onSaved: (plan: string) => void;
  onCancel?: () => void;
}) {
  const fieldId = useId();
  const field = useRef<HTMLInputElement>(null);
  const [text, setText] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const pending = usePendingCommand();
  useEffect(() => { setText(initial); }, [initial]);
  // Opened by «Modifica» (it can be cancelled): the keyboard lands in the field.
  const opened = onCancel !== undefined;
  useEffect(() => { if (opened) field.current?.focus(); }, [opened]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const plan = text.trim();
    if (!plan) {
      setMessage('Scrivi quando farai le review.');
      field.current?.focus();
      return;
    }
    setBusy(true);
    setMessage('');
    try {
      await client.saveReturnPlan({ commandId: pending.commandId(`save:${plan}`), text: plan });
      pending.settle();
      onSaved(plan);
    } catch (error) {
      pending.settle(error);
      setMessage(failure(error, 'Piano non salvato: controlla la connessione e riprova.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={(event) => void save(event)}>
      <PlanField id={fieldId} value={text} disabled={busy} onChange={setText} inputRef={field} />
      <p>
        <button type="submit" data-testid="return-plan-editor-save" disabled={busy}>{submitLabel}</button>
        {onCancel && <>{' '}<button type="button" data-testid="return-plan-editor-cancel" disabled={busy} onClick={onCancel}>Annulla</button></>}
      </p>
      {message && <p role="alert">{message}</p>}
    </form>
  );
}

/** V10 in «Account»: the plan can be set or changed at any time, also after «Non ora»; it is never imposed. */
export function ReturnPlanSettings({ client }: { client: MentatClient }) {
  const [view, setView] = useState<ReturnPlanView | null>(null);
  const [failed, setFailed] = useState(false);
  const [message, setMessage] = useState('');
  const load = useCallback(() => {
    void client.getReturnPlan().then((value) => { setView(value); setFailed(false); }).catch(() => setFailed(true));
  }, [client]);
  useEffect(load, [load]);
  return (
    <Card title="Piano per le review" label="Piano per le review" className="return-plan-settings"
      description="Un momento concreto della giornata in cui fai le review. Facoltativo, si cambia quando vuoi."
      actions={view && <Badge tone={view.returnPlan ? 'success' : 'neutral'} dot={!!view.returnPlan}>{view.returnPlan ? 'Piano salvato' : 'Nessun piano'}</Badge>}>
      {failed && !view && <p role="alert">Il piano per le review non è disponibile.</p>}
      {!view && !failed && <p className="muted">Caricamento del piano…</p>}
      {view && (
        <>
          <p className="return-plan-current">{view.returnPlan ? `Il tuo piano: «${returnPlanSentence(view.returnPlan.text)}».` : 'Nessun piano salvato. Se vuoi, scrivi quando farai le review.'}</p>
          <ReturnPlanEditor client={client} initial={view.returnPlan?.text ?? ''} submitLabel="Salva il piano"
            onSaved={(plan) => { setMessage(`Piano salvato: «${returnPlanSentence(plan)}».`); load(); }} />
        </>
      )}
      <p role="status" aria-live="polite">{message}</p>
    </Card>
  );
}

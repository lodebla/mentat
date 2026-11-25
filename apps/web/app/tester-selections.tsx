'use client';

import { useEffect, useState } from 'react';
import type { ProjectSnapshot, TesterSelection, TesterSelectionBlock, TesterSelectionsView } from '@mentat/contract';
import type { MentatClient } from '@mentat/sdk';

/** The rules of the policy in words, in the order the code applies them. The band moves only by what the learner did and asked; nothing else is a criterion. */
const RULES: readonly { id: string; text: string }[] = [
  { id: 'recent_window', text: 'Finestra recente: contano le ultime tre prove valide del target, in qualsiasi sessione; le prove contestate, invalidate, date dopo un chiarimento o interrotte da un guasto tecnico non contano.' },
  { id: 'learner_request', text: 'Richiesta del learner: vale solo se la citazione si ritrova, parola per parola, in un messaggio dello stesso learner scritto dopo l’ultimo esercizio; altrimenti è ignorata e la scelta resta quella della policy.' },
  { id: 'persistent_error', text: 'Errore persistente: durante lo studio guidato, due prove di fila non superate fermano la scelta (una verifica diretta o un test-out non sono fermati), finché un aiuto del Tutor sul punto o una richiesta verificata del learner non la sblocca; in quel caso si riparte dalla stessa fascia.' },
  { id: 'band', text: 'Fascia: senza prove si parte dall’intermedia; una prova superata e dichiarata facile sale di un gradino; superata senza dirlo facile, o non superata, la fascia resta; «più sfida» sale, «consolidare» e «meno carico» scendono di un gradino.' },
  { id: 'fixed', text: 'Vincoli fissi: solo item validati del target e del livello richiesti, non ritirati e diversi dall’ultimo somministrato; stabiliscono quali item il filtro di richiamo può vedere.' },
  { id: 'recall', text: 'Richiamo: quando il ripasso è in scadenza e il livello misura il richiamo, si scelgono solo item che lo misurano; se il pool non ne ha, il richiamo non è misurato e si somministra un item ordinario.' },
  { id: 'hard_ceiling', text: 'Tetto difficile: un item difficile già visto non torna; se non ce n’è uno nuovo la scelta si ferma al tetto.' },
  { id: 'availability', text: 'Disponibilità: se la fascia richiesta non ha item, si usa la più vicina e se ne chiede una nuova in background; se il target ha già le evidenze richieste non si genera nulla.' },
  { id: 'candidate', text: 'Candidato: tra gli item idonei si sceglie quello mai mostrato o usato meno di recente.' },
];

const blockedText: Record<NonNullable<TesterSelection['blockedReason']>, string> = {
  persistent_error: 'errore persistente: nessun esercizio',
  history_item_missing: 'item dell’ultima prova non più disponibile: nessun esercizio',
  no_new_item: 'nessun nuovo esercizio disponibile',
  verification_unavailable: 'verifica non disponibile',
};
const requestText = (choice: TesterSelection | TesterSelectionBlock): string => choice.learnerRequest.status === 'verified'
  ? `richiesta verificata: «${choice.learnerRequest.quote}»`
  : choice.learnerRequest.status === 'ignored' ? 'richiesta ignorata: citazione non trovata' : 'nessuna richiesta del learner';

function Steps({ choice }: { choice: TesterSelection | TesterSelectionBlock }) {
  return <ol aria-label="Passi della policy">{choice.steps.map((step) => <li key={`${step.kind}:${step.rule}`} data-testid={`tester-selection-step-${step.kind}`} data-applied={step.applied}>
    <strong>{step.applied ? 'Applicato' : 'Non applicato'}</strong>: {step.text}
  </li>)}</ol>;
}

/** Why each challenge of a project was chosen or refused, as the code stored it before the outcome; the rules of the policy come first, in words. */
export function TesterSelections({ snapshot, client }: { snapshot: ProjectSnapshot; client: MentatClient }) {
  const [view, setView] = useState<TesterSelectionsView | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    setFailed(false);
    client.getTesterSelections(snapshot.projectId).then((loaded) => { if (current) setView(loaded); }).catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [client, snapshot.projectId, snapshot.asOfSeq]);
  if (failed) return <p role="status">Motivi delle scelte non disponibili per {snapshot.topic}.</p>;
  if (!view) return null;
  return <section aria-label={`Motivi delle scelte del progetto ${snapshot.topic}`} data-testid={`tester-selections-${snapshot.projectId}`}>
    <h4>Motivi delle scelte: {snapshot.topic}</h4>
    <details open>
      <summary data-testid={`tester-selection-rules-toggle-${snapshot.projectId}`}>Regole della policy, in parole</summary>
      <ul data-testid="tester-selection-rules">{RULES.map((rule) => <li key={rule.id}>{rule.text}</li>)}</ul>
    </details>
    <p>Ogni scelta è letta da ciò che il codice aveva davanti prima dell’esito: l’esito non la cambia.</p>
    {view.selections.length === 0 && view.blocks.length === 0 ? <p data-testid="tester-selections-empty">Nessuna scelta registrata per questo progetto.</p> : null}
    {view.selections.map((choice) => <article key={choice.exerciseId} aria-label={`Scelta dell’esercizio ${choice.candidateItemId ?? choice.exerciseId}`} data-testid={`tester-selection-${choice.exerciseId}`}>
      <h5>Esercizio {choice.candidateItemId} · {choice.targetId} livello {choice.level}</h5>
      <p>Politica <code>{choice.policyVersion}</code>, regola applicata <code>{choice.ruleApplied}</code>, fascia richiesta {choice.requestedBand ?? 'nessuna'}, scelta {choice.selectedBand ?? 'nessuna'}; {requestText(choice)}.</p>
      <Steps choice={choice} />
    </article>)}
    {view.blocks.map((block) => <article key={block.blockId} aria-label={`Scelta rifiutata per ${block.targetId}`} data-testid={`tester-selection-block-${block.blockId}`}>
      <h5>Scelta rifiutata · {block.targetId} livello {block.level}</h5>
      <p>Politica <code>{block.policyVersion}</code>, regola <code>{block.ruleApplied}</code>: {block.blockedReason ? blockedText[block.blockedReason] : 'nessun esercizio'}; {requestText(block)}.</p>
      <Steps choice={block} />
    </article>)}
  </section>;
}

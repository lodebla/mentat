---
name: verify-turni-tutor
description: "Verifica con TLA+ che «Ferma» e «Riprova» agiscano solo sulla risposta mostrata e che la coda dei messaggi non si blocchi in Mentat. Usala se tocchi tutor_turns, failedTurnId, stop_turn, delivery_status, takeQueuedMessages o deliverQueuedTutorMessages."
---

# Turni del Tutor: coda, «Ferma», «Riprova»

**Regole.**

- `ActsOnSeen`: «Ferma» e «Riprova» agiscono solo sulla risposta che la scheda mostrava.
- `RetriedOnce`: una risposta fallita si ripete una volta sola, anche da due schede.
- `QueueMoves`: un messaggio resta in coda solo se c’è una risposta aperta o un errore visibile.

**Danno.** Una scheda vecchia potrebbe fermare la risposta a un’altra domanda, pagare due volte la stessa risposta o lasciare un messaggio senza risposta.

## Esegui

Dalla radice di Mentat, dopo `pnpm install --frozen-lockfile`. La CI esegue lo stesso comando a ogni push:

```sh
pnpm verify:models verify-turni-tutor
```

- `VERIFICA NON CONFERMATA`: il file coperto è cambiato. Non è un verdetto sul prodotto.
- `VIOLAZIONE`: la traccia è una sequenza di due schede. Riproducila con due `MentatClient`. Se è possibile è un difetto, altrimenti correggi il modello.
- `NON SCOPERTO`: una variante di `models.json`, senza una protezione del codice, non viola più la regola.

## Cosa copre

| Modello | Codice in `packages/db/src/tutor-conversation.ts` |
| --- | --- |
| `Send` | `sendTutorMessage` con un testo: in coda se `holdingTurn` esiste, altrimenti un turno nuovo e `takeQueuedMessages`. |
| `Retry` | `sendTutorMessage` con `retry` e `failedTurnId`: l’ultimo turno, fallito e non fermato. Con un turno aperto nato dallo stesso errore restituisce la stessa ricevuta, senza effetto. |
| `Stop` | `stopTutor`: `turnId` mostrato, effetto solo se il turno è aperto. |
| `Close` | `deliverQueuedTutorMessages`, nella transazione di `stopTutor` e in quella che pubblica la risposta (`apps/web/src/lib/tutor-conversation.ts`). |
| `Fail` | `failTutorTurn` e `markTutorTurnFailed`. Anche una consegna rifiutata perché è cambiata la libreria (`library_changed`) chiude il turno come fallito, nella stessa transazione. |
| `taken` | `takeQueuedMessages`: il tratto iniziale fino a una scelta «Riformula», mai una lista vuota in un turno nuovo senza errore. Il commento di un esercizio (`exercise`) si ferma anche prima di «Spiegami di nuovo questo»: il seguito resta in coda dietro al turno aperto. |
| Un comando per volta | `runCommand`, con il blocco del progetto. |

Due schede, fino a quattro turni e due messaggi in coda, in ogni ordine.

Fuori dal modello: cambio di nodo o di chat, prove ed esercizi che trattengono la coda, ritorno dopo un esito, attività con un messaggio proprio, ripetizione dello stesso comando (la stessa ricevuta), contenuto delle risposte.

## Se cambia il codice

1. Confronta i due file coperti con la tabella e cerca nuovi punti che scrivono `tutor_turns.status` o `tutor_entries.delivery_status`.
2. Aggiorna le azioni dal codice. Non allentare le regole.
3. Solo dopo il confronto: `pnpm verify:models --confirm verify-turni-tutor`.

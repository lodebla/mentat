---
name: verify-risposta-contestazione
description: "Verifica con TLA+ che la risposta del Tutor a una contestazione non si paghi due volte, non compaia ad account sospeso e non resti in attesa per sempre in Mentat. Usala se tocchi exercise_contestation_replies, advanceContestationReply, processReply, openContestationReplies, retry_contestation_reply o la ripresa dopo un riavvio o una riattivazione."
---

# Risposta a una contestazione: una chiamata, un esito

**Regole.**

- `PaidOnce`: un tentativo chiama il fornitore al massimo una volta, anche dopo un arresto del server.
- `NothingWhileSuspended`: nessuna risposta compare mentre l’account è sospeso.
- `RetriedOnce`: da un errore nasce un solo tentativo nuovo, anche da due schede.
- `NoStrandedReply`: con il server acceso e l’account attivo, una richiesta aperta ha sempre un processo che la conclude.

**Danno.** Chi studia paga due volte la stessa spiegazione, oppure vede «Il Tutor sta preparando la spiegazione» e non può né leggerla né richiederla.

## Esegui

Dalla radice di Mentat, dopo `pnpm install --frozen-lockfile`. La CI esegue lo stesso comando a ogni push:

```sh
pnpm verify:models verify-risposta-contestazione
```

- `VERIFICA NON CONFERMATA`: un file coperto è cambiato. Non è un verdetto sul prodotto.
- `VIOLAZIONE`: riproduci la traccia in `tests/E16-contestation.test.ts`. Se è possibile è un difetto, altrimenti correggi il modello.
- `NON SCOPERTO`: una variante di `models.json`, senza una protezione del codice, non viola più la regola.

## Cosa copre

| Modello | Codice |
| --- | --- |
| `Arrived`, `seen` | `packages/db/src/contestation-replies.ts` `openContestationReplies`: lo stato letto quando la richiesta è trovata, solo per account attivi. |
| `Take`, `wait`, `Leave` | `apps/web/src/lib/contestation-reply.ts` `processReply`: blocco consultivo per tentativo, per tutta la chiamata. Il comando rinuncia, la ripresa aspetta. |
| `Start`, `claim` | `advanceContestationReply` con `start`: da `pending` a `running` una sola volta. Una richiesta iniziata senza proprietario diventa `failed`, costo `uncertain`. |
| `Call`, `Finish` | `invoke`, poi `advanceContestationReply` con `finish`: `held` se l’account è sospeso. |
| `Release` | `advanceContestationReply` con `start` su `held`: nessuna chiamata. |
| `Reactivate`, `Restart` | `resumeAccountWork` e `startRuntime` in `apps/web/src/lib/runtime.ts`, cambio e recupero della password. |
| `Retry`, `replyId` | `retryContestationReply`, con il blocco del progetto di `runCommand`. |

Due processi web, due schede, tre tentativi e due risvegli, in ogni ordine.

Fuori dal modello: archiviazione del progetto (chiude il tentativo), cancellazione dell’account, perdita della sola connessione che tiene il blocco, contenuto e costo della risposta.

## Se cambia il codice

1. Confronta i file coperti con la tabella e cerca nuovi punti che scrivono `exercise_contestation_replies.status`.
2. Aggiorna le azioni dal codice. Non allentare le regole.
3. Solo dopo il confronto: `pnpm verify:models --confirm verify-risposta-contestazione`.

# Studiare con il Tutor

Chi studia scrive nella chat del nodo, continua a scrivere mentre il Tutor risponde e ritrova tutto quando torna.

## Sub-features

- `tutor-invio`: Invio manda, Maiusc+Invio va a capo, la risposta compare nella chat.
- `tutor-coda`: un messaggio scritto durante la risposta aspetta il suo turno.
- `tutor-ferma`: Ferma interrompe solo la risposta in corso.
- `tutor-ritorno`: la conversazione e la bozza restano dopo un ricaricamento.

## How to get to it (user POV)

- Da «Oggi», apri il progetto e scegli lo studio del nodo.
- Dalla mappa, apri un nodo disponibile.

## Driving it with Playwright

Preconditions: nessuna oltre a quelle comuni.

- **Messaggio e ritorno.** `pnpm -s test:e2e T02-tutor-conversation.spec.ts`. Il messaggio inviato e la risposta restano dopo la riapertura.
- **Ferma e coda.** `pnpm -s test:e2e T07-stop-queue.spec.ts`. Il messaggio in coda parte solo dopo la fine della risposta.
- **Riprendere dopo una pausa.** `pnpm -s test:e2e H02-tutor-return.spec.ts`.

## Gotchas

- «Messaggio al Tutor» esiste prima che la chat sia pronta: aspetta che `tutor-send` sia abilitato.
- Un comando in costruzione (`/…`) non si invia con Invio finché il pannello è aperto.

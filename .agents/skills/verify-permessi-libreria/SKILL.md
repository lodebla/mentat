---
name: verify-permessi-libreria
description: "Verifica con TLA+ che una risposta del Tutor non arrivi in chat se usa materiali della libreria scollegati nel frattempo in Mentat. Usala se tocchi turn-library.ts, libraryGrants, grant_id, artifact_library_bindings, list_artifacts o la consegna della risposta."
---

# Libreria: nessuna risposta con un permesso ritirato

**Regole.**

- `OnlyLive`: in chat arriva solo una risposta scritta con permessi ancora validi. Un collegamento rifatto è un permesso nuovo.
- `NoRenewal`: una risposta non usa mai un collegamento nato dopo il suo inizio, nemmeno in un ritentativo automatico.

**Danno.** Chi studia toglie un materiale dal progetto e il Tutor lo propone lo stesso.

## Esegui

Dalla radice di Mentat, dopo `pnpm install --frozen-lockfile`. La CI esegue lo stesso comando a ogni push:

```sh
pnpm verify:models verify-permessi-libreria
```

- `VERIFICA NON CONFERMATA`: un file coperto è cambiato. Non è un verdetto sul prodotto.
- `VIOLAZIONE`: la traccia è una sequenza di collegamenti e di passi del Tutor. Riproducila come in `tests/LIBRARY.test.ts`. Se è possibile è un difetto, altrimenti correggi il modello.
- `NON SCOPERTO`: una variante di `models.json`, senza una protezione del codice, non viola più la regola.

## Cosa copre

| Modello | Codice |
| --- | --- |
| Permesso `<<b, n>>` | `0174_Y03_library_grants.sql`: `grant_id` è nuovo per ogni riga di `artifact_library_bindings`. |
| `Link`, `Unlink` | `packages/db/src/artifact-library.ts` `changeArtifactLibrary`, con il blocco dei progetti dell’account. `Unlink` vale anche quando l’originale esce dalla libreria. |
| `Start`, `Read` | `apps/web/src/lib/turn-library.ts` `turnLibrary`: scelta fatta all’inizio, poche voci nel primo messaggio, il resto solo con `list_artifacts`. |
| `Resend` | `restart`: butta i messaggi precedenti e cerca solo fra i permessi già scelti. |
| `Answer` | `proof` in `apps/web/src/lib/tutor-conversation.ts`: salva in `libraryGrants` tutti i permessi mostrati. |
| `Commit` | `lockTurnLibrary` nella transazione di consegna: blocca i progetti, rilegge i permessi, poi pubblica oppure segna `library_changed`. |

Due materiali, fino a quattro collegamenti, ogni ordine, con «Riprova» dopo un rifiuto.

Fuori dal modello:

- `current()` prima di ogni richiesta al provider. Riduce i dati inviati dopo un ritiro, ma una richiesta già partita non si richiama.
- Il cambio dell’obiettivo o del contenuto: `listLibraryArtifacts` e `tests/LIBRARY.test.ts`.
- Una risposta salvata prima di `libraryGrants`: senza prova è rifiutata una volta.
- Prove, Teach Back ed esempi, che non leggono la libreria (`mayReadLibrary`).
- Il riuso di una copia già in chat: resta visibile dopo lo scollegamento.

## Se cambia il codice

1. Confronta i file coperti con la tabella. Cerca nuovi punti che leggono `artifact_library_bindings` o che mostrano materiali al modello.
2. Aggiorna le azioni dal codice. Non allentare le regole.
3. Solo dopo il confronto: `pnpm verify:models --confirm verify-permessi-libreria`.

# Mappa dei percorsi

Ogni file descrive una funzione dal punto di vista di chi studia, come si raggiunge e quale spec la prova.

## Condizioni comuni

- Build in `apps/web/.next-test-build-local` e Postgres raggiungibile, come in [`SKILL.md`](../SKILL.md).
- Ogni spec parte da un’istanza vuota e crea il proprio account.
- I comandi sotto omettono, per brevità, `MENTAT_TEST_EVIDENCE=1 MENTAT_TEST_WEB_BUILD_DIR=.next-test-build-local`.

## Funzioni

- [Studiare con il Tutor](./tutor.md): messaggi, coda, ripresa della chat.
- [Comandi della chat](./comandi.md): `/practice`, `/verify`, `/example` e gli altri.
- [Rispondere a un esercizio](./esercizio.md): prova, voto, ritorno al Tutor.
- [Scegliere da dove partire](./percorso.md): mappa, pretest, ingresso nei nodi.
- [Studiare i propri materiali](./notebook.md): brani, note, Appunti.
- [Riusare un materiale](./libreria.md): salvataggio, collegamento, ritiro.
- [Provare il codice](./codice.md): laboratorio, tappe, domanda al Tutor.

## Come riferire l’esito

Nomina funzione, spec e traccia. Un percorso non eseguito va dichiarato con il motivo, non sostituito con un altro.

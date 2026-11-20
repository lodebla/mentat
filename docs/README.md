---
title: Mentat — documentazione
lastUpdated: 2026-11-12
knowledge:
  - intent
  - observed

# Mentat — documentazione

Indice per persone e agenti. F01–F02 aggiungono i primi percorsi eseguibili; `observed` indica ciò che codice e test dimostrano.

## Fonti canoniche

- [Specifica dell'MVP](../learning-harness-mvp-spec.md): requisiti di prodotto. Prevale sulle sintesi di questa cartella, salvo dove un ticket risolto la rivede esplicitamente.
- [Mappa delle decisioni](../.scratch/mentat-mvp/map.md) e [ticket risolti](../.scratch/mentat-mvp/issues/): scelte dell'autore, sezione `Answer` di ciascun ticket.
- [Catalogo delle sette spec di implementazione e dei ticket](../.scratch/mentat-mvp/specs.md) e [punti di attenzione aperti](../.scratch/mentat-mvp/attenzioni.md).

## Pagine

- [Panoramica dell'architettura](architecture/overview.md): stack, struttura prevista, ordine di costruzione e seam di test.
- [Orientamento del pretest](architecture/pretest.md): selezione della frontiera, classificazioni e validità dei supporti.
- [Selezione degli esercizi](architecture/exercises.md): policy pura e versionata per difficoltà e candidato.
- [Storico ricercabile e domande aperte](architecture/history.md): strumenti di storico del Tutor, log paginato, domande aperte.
- [Sviluppo](development.md): avvio, seam di test e procedure per estendere API, worker e migrazioni.
- [Decisione: FSRS riceve solo `Good`/`Again`](decisions/fsrs-solo-good-again.md).

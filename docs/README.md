---
title: Mentat — documentazione
lastUpdated: 2026-11-27
knowledge:
  - intent
  - observed
---

# Mentat — documentazione

Indice per persone e agenti; `observed` indica ciò che codice e test dimostrano. Le pagine di architettura con `verified_against_commit` descrivono lo stato a quel commit.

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
- [Decisione: SQL scritto a mano, controllato contro lo schema](decisions/sql-scritto-a-mano-controllato.md): perché `pnpm sql:check` e non Drizzle.
- [Commit della valutazione](architecture/assessment-commit.md): confine atomico di valutazione, evidenze e memoria.
- [Review](architecture/review.md): piano del giorno, sessioni di review e rientri.
- [Telemetria](architecture/telemetry.md): livelli, preparazione e invio.
- [Uscita di rete](architecture/egress.md): policy condivisa delle richieste in uscita.
- [Accessibilità](accessibility.md): requisiti e prove automatiche.
- [Matrice di sicurezza](security-matrix.md): minacce, controlli, prove e accesso di ogni rotta.
- [Iterazione](iteration.md): lettura delle iterazioni.
- [Prerequisiti di apertura](opening-prerequisites.md): cosa va verificato prima di aprire l’istanza ad altri.
- [Punti aperti del flusso di apprendimento](open-points.md): lavoro previsto, punti da decidere, limiti accettati e righe delle specifiche da allineare.

---
title: FSRS riceve solo Good/Again
lastUpdated: 2026-11-11
knowledge:
  - decision
  - intent
sources:
  - ".scratch/mentat-mvp/issues/13-integrazione-fsrs-storico.md | 0612ac3695d7c1e51dbc80ac74378d4c406fbe59 | lines 30-64"
  - "learning-harness-mvp-spec.md | 949fb2efae510f58b668a891428b348ec4ae6b50 | lines 509-546, 2337-2360, 2475-2515"
---

# FSRS riceve solo `Good`/`Again`

Decisione dell'autore del 2026-11-10 ([ticket 13](../../.scratch/mentat-mvp/issues/13-integrazione-fsrs-storico.md), Q4). Rivede la mappatura originaria di §4.9, che usava anche `Hard` ed `Easy` in base all'autovalutazione.

## Regola

Solo le risposte agli esercizi L2 `recall` sono osservazioni FSRS. Il rating dipende unicamente dall'esito del richiamo:

| Richiamo osservato | Rating FSRS |
| --- | --- |
| `success` | `Good` |
| `failure` | `Again` |
| `not_measured` | nessuno |

La difficoltà percepita dal learner («Facile», «Impegnativo», «Molto difficile», «Non so dirlo») non modifica il rating né le scadenze.

## Motivi

1. **La sensazione di facilità prevede male il ricordo futuro.** La fluidità del recupero immediato non è un buon indice della ritenzione ([Benjamin, Bjork e Schwartz 1998](https://pubmed.ncbi.nlm.nih.gov/9503651)).
2. **Autovalutazioni imprecise peggiorano la ritenzione** ([Dunlosky e Rawson 2012](https://eric.ed.gov/?id=EJ964388)).
3. **Un recupero faticoso ma riuscito può consolidare di più** ([Pyc e Rawson 2009](https://eric.ed.gov/?id=EJ834321)). Lettura di questa pagina, non del ticket: tradurre la fatica in `Hard` accorcerebbe l'intervallo proprio dopo il recupero più utile.
4. **FSRS funziona anche con i soli `Again`/`Good`** ([FAQ FSRS](https://docs.ankiweb.net/faqs/frequently-asked-questions-about-fsrs)): i quattro pulsanti non sono necessari al modello.

Inferenza registrata nel ticket, non verificata: i pesi predefiniti di FSRS sono stimati sui pulsanti di Anki, premuti dopo aver visto la risposta; in Mentat la difficoltà si chiede prima dell'esito, quindi non è lo stesso segnale.

Modello di riferimento: Engram, dove la sicurezza dichiarata alimenta solo calibrazione e ipercorrezione, mai lo scheduler.

## Conseguenze

- La difficoltà percepita resta registrata e serve alla scelta della fascia (ticket 06: «Facile» dopo un `pass` porta a B+1), al Tutor e alla calibrazione con esito ed Elo (§15.8.9).
- Sull'evidenza si salvano, immutabili, `recallOutcome`, rating applicato e versione della regola di conversione. Cambiare regola è una nuova policy con migrazione esplicita a ricalcolo completo, mai una reinterpretazione del passato.
- Le simulazioni del ticket mostrano intervalli ragionevoli con la sola coppia: risposte sempre corrette 4,8 → 26,2 → 92,4 → 293 giorni; un errore riporta la scheda a ore e la fa risalire.
- Il diagramma di §4.2 e la motivazione del ticket 11 che presuppongono quattro rating sono superati da questa decisione.

## Alternative scartate o rinviate

- **Mappatura a quattro rating da autovalutazione** (§4.9 originaria): scartata per i motivi sopra.
- **`Easy` per risposta molto veloce e dichiarata «Facile»** (Q6): rinviata. Tempi, durata stimata, difficoltà ed esito si raccolgono dal primo giorno; si attiva come nuova policy solo se, nell'iterazione continua, quelle risposte risultano stabilmente ricordate sopra la retention desiderata a parità di intervallo (§15.8.16).

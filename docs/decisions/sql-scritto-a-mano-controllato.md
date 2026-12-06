---
title: SQL scritto a mano, controllato contro lo schema
lastUpdated: 2026-12-06
knowledge:
  - decision
  - intent
  - observed
verified_against_commit: 59ea3ced
sources:
  - "package.json | b95ae3069810fc915da9a1fa508185fd57092e9c | lines 13"
  - ".github/workflows/ci.yml | 709c5cd9466e679c7e2b85e43c1036f91cac1fad | lines 48"
  - "packages/sql-check/src/check.ts | 298982c72912e34be1ac92b88290f65e9bbbfcaf"
  - "packages/sql-check/src/inventory.ts | 4679a4df760659a6f5f9d1a209c6b34f1d4b9ede"
  - "packages/sql-check/baseline.json | 5ed3e63b65709a6de663ca837ac3234084281b75"
---

# SQL scritto a mano, controllato contro lo schema

Decisione dell'autore del 2026-11-29, chiusa il 2026-12-06. Rivede la riga «Postgres con Drizzle» dello stack (§16.4 della [specifica](../../learning-harness-mvp-spec.md)) e le righe corrispondenti della [spec delle fondamenta](../../.scratch/mentat-fondamenta/spec.md).

## Regola

- Il codice legge e scrive Postgres con SQL scritto a mano, attraverso `pg`.
- Le migrazioni in `packages/db/migrations/` sono l'unica descrizione dello schema del prodotto.
- `pnpm sql:check` confronta con lo schema migrato le chiamate del prodotto che riconosce, per le parti che può dimostrare dal codice: testo SQL, parametri, tipo di riga. Gira in CI nel job `checks`; un errore blocca.
- Una parte che il controllo non può verificare è ammessa solo se la chiamata è elencata in `packages/sql-check/baseline.json`, con il motivo. Ciò che il controllo non vede affatto è nei limiti noti.
- Mentat non usa Drizzle né un altro ORM o query builder.

Il funzionamento del comando, il diagramma del flusso e i limiti noti sono in [Sviluppo, «Controllo SQL»](../development.md#controllo-sql-pnpm-sqlcheck).

## Contesto

La spec prevedeva Drizzle. Il codice è stato scritto invece con SQL `pg`: circa 2.200 chiamate. Di Drizzle restavano la dipendenza e uno schema TypeScript parziale (`packages/db/src/schema.ts`), che nessuna query usava e che non seguiva più le migrazioni.

Con l'SQL come testo dentro TypeScript, tre errori passavano typecheck e lint e comparivano solo all'esecuzione:

- una colonna o una tabella che non esiste (è successo: l'export dei dati leggeva `projects.name`);
- un tipo di riga dichiarato nel codice che non corrisponde a ciò che la query restituisce;
- parametri in numero o di tipo sbagliato.

L'autore voleva il controllo di colonne e tipi prima dell'esecuzione. L'ordine deciso il 2026-11-29: prima provare uno strumento che controlli le query esistenti contro lo schema reale; passare a Drizzle solo se lo strumento non regge.

## Prova e scelta

Due varianti, provate sullo stesso commit con gli stessi difetti seminati.

| | Controllo autonomo sulle chiamate `pg` (scelto) | SafeQL con riscrittura delle chiamate |
| --- | --- | --- |
| Difetti seminati trovati | 10 su 11 | non trova il bug di `projects.name`, perché quella query passa da una funzione di aiuto |
| Codice del prodotto modificato | nessuna riga | 133 file; in 363 query cambia l'SQL inviato |
| Segnalazioni sul codice esistente | 7, tutte tipi di riga in disaccordo con la loro query | 388 |
| Tempo e memoria | 17 s, 1,3 GB | 72 s, 2,3 GB |

Un secondo modello, di un altro fornitore, ha giudicato le due varianti in modo indipendente ed è arrivato alla stessa scelta.

## Motivi

1. **Dà ciò che si chiedeva a Drizzle.** Per le parti controllate, colonne, tabelle, parametri e tipi delle righe sono verificati prima dell'esecuzione.
2. **Chi giudica è Postgres.** Ogni query controllata è analizzata da un server vero sullo schema prodotto dalle migrazioni, senza essere eseguita. Non c'è un secondo modello dello schema che possa divergere, come era successo a `schema.ts`.
3. **Nessuna riscrittura.** Portare circa 2.200 chiamate a Drizzle avrebbe cambiato l'SQL inviato in tutto il prodotto, con il rischio di regressioni in ogni funzione.
4. **Ciò che non è controllato si vede.** Una query conta come controllata solo se il suo testo è dimostrabile dal codice; tutte le altre stanno nell'elenco, una per una.

## Conseguenze

- Alla chiusura della decisione (commit `ad365b17`, numeri riportati dall'esecuzione del comando) il controllo copre l'SQL di 2.141 chiamate. Altre 13 sono istruzioni di servizio (`ALTER`, `TRUNCATE` e simili), che Postgres verifica solo quando le esegue, e 48 non sono controllate: quasi tutte hanno un SQL non dimostrabile dal codice, una contiene più istruzioni in un solo testo. L'elenco contiene 84 chiamate: queste 61, più 23 di cui è controllato l'SQL ma non i parametri.
- Il controllo ha trovato un difetto reale: `listEvaluationAttempts` dichiarava campi `partialText*` che la query non leggeva. È corretto.
- Chi aggiunge una query non controllabile deve renderla controllabile oppure aggiornare l'elenco nella stessa modifica.
- Non è una prova formale: i limiti noti sono elencati in [Sviluppo](../development.md#controllo-sql-pnpm-sqlcheck). Non controlla la logica di una query valida, né l'SQL dei test.
- L'SQL composto a pezzi resta scritto a mano. Più una query è dinamica, più è probabile che finisca nell'elenco delle non controllate.
- Il controllo usa un interno di `pg` per parlare con il server. `packages/sql-check/src/transport.test.ts` fallisce se un aggiornamento di `pg` lo cambia.
- La dipendenza `drizzle-orm` e `packages/db/src/schema.ts` sono rimossi.

## Quando riaprire la decisione

- L'elenco delle chiamate non controllate cresce, o vi entrano query centrali del prodotto.
- Un aggiornamento di `pg` o di Postgres rende il controllo inaffidabile e il test del transport non basta a ripararlo.
- Serve comporre query in modo dinamico in molti punti, cioè il lavoro per cui un query builder è fatto.

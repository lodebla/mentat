---
title: Iterazione — ciclo, letture e confronto fra periodi
lastUpdated: 2026-11-27
knowledge:
  - intent
  - observed
---

# Iterazione: ciclo, letture e confronto fra periodi

L’autore usa Mentat come tester e lo migliora per cicli (spec *Iterazione*, «Ciclo di iterazione»; §17). Questa pagina descrive il ciclo, la
presentazione delle letture proposta e il confronto fra periodi (I24). I prerequisiti per aprire ad altri learner sono in
[opening-prerequisites.md](opening-prerequisites.md). Non è un sistema di gestione delle iterazioni: nessun registro, stato o comando.

## Ciclo di iterazione

1. **Uso.** L’autore studia sui propri obiettivi reali; i domini di prova (System Design, statistica di base, il repository di Mentat) sono
   casi utili, non coorti.
2. **Osservazione delle metriche e dei casi concreti.** Lettura personale, cruscotto personale, costi e vista tester, partendo da errori
   riproducibili e segnali convergenti; un caso concreto (una valutazione, una selezione, un richiamo) si apre dalla vista tester.
3. **Modifica versionata.** Ogni cambio di una rubrica, di una definizione di misura, di un parametro (`elo-v1`, FSRS, soglia della metà,
   verifica dei modelli) o di una policy è una nuova versione con la sua data di introduzione; le versioni precedenti restano leggibili.
4. **Nuova verifica e confronto.** Nuova verifica tecnica (test, `mentat models verify`, calibrazione del Reviewer), poi il confronto fra
   un periodo prima e uno dopo il cambio con il «Confronto fra periodi» della lettura personale, che dichiara ciò che limita il confronto.

Senza dati si continua a osservare: una finestra «non valutabile» o un campione piccolo non è un motivo per cambiare qualcosa. Non si
modificano mai retroattivamente rubriche, definizioni o denominatori: un periodo chiuso resta letto con le versioni, le revisioni e i
denominatori che aveva, anche dopo una patch della roadmap o una nuova versione di una misura (la lettura di un periodo passato lo
dimostra in `tests/I24-acceptance.test.ts`). Con un Reviewer incoerente si controllano rubrica e valutazione; con un richiamo debole si
distinguono problemi didattici, misure non idonee e configurazione FSRS; con un costo eccessivo si analizzano i ruoli.

Un confronto personale prima/dopo è descrittivo: non è una prova causale, non è una certificazione e un risultato positivo su un argomento
non prova un’efficacia universale.

## Presentazione PROPOSTA, non ancora scelta con l’autore

Presentazione proposta dall’implementazione il 2026-11-27 sul prototipo costruito con i dati reali del prodotto (le stesse letture
servite all’autore): non è ancora scelta con l’autore, che la confermerà o la cambierà sui propri dati. Le due forme della lettura
personale («In parole» e «In tabella», V10) restano entrambe disponibili e mostrano le stesse misure. La forma proposta di partenza è
«In parole», con queste regole:

- **Milestone e patch:** le prime milestone storiche restano elencate («Obiettivi appresi per la prima volta») anche dopo una patch; la
  «Padronanza corrente» segue la revisione corrente, per cui un target precisato da una patch è «da riconfermare» o «in corso», mai
  «padroneggiato» per eredità.
- **Ricordo osservato e FSRS:** il ricordo osservato (richiami reali) ha la sua sezione; la «Stima FSRS» è separata e dichiara di essere
  una stima del modello di memoria, non un ricordo osservato.
- **Ritenzione:** per circa 7, 30 e 90 giorni valgono rispettivamente 5–9, 25–35 e 80–100 giorni reali inclusi dall’ultima prova di memoria valida dello stesso obiettivo e revisione. Conta i richiami e gli obiettivi distinti: due tentativi sullo stesso obiettivo non sono due obiettivi verificati. Senza richiami idonei la quota non è valutabile, non è 0%.
- **A fine periodo:** per ogni obiettivo nella versione corrente, distingui prima misura assente, troppo presto, finestra aperta e finestra chiusa senza una nuova prova valida. È una fotografia separata dalla quota: ogni nuova misura fa ripartire il tempo. Non rinviare i ripassi per arrivare a tre mesi.
- **Denominatori:** ogni misura dice «N su D (che cosa conta D)», i casi non misurati, la numerosità e la versione della definizione.
- **Prior e ricalcoli (vista tester):** un target mai somministrato ha la «stima iniziale (prior)»; un aggiornamento Elo rifatto dopo una
  contestazione è «ricalcolato», distinto da un nuovo tentativo.
- **Guasti e costi:** un guasto tecnico senza voto è contato a parte («Guasti tecnici senza voto»), mai come risposta errata; un costo
  non noto è «non disponibile» e le chiamate senza costo noto sono contate a parte, mai sommate come zero.
- **Confronto fra periodi:** quattro date (giorni UTC) e «Confronta»; per ogni periodo una frase legge insieme velocità e ricordo; poi
  l’elenco «Differenze che limitano il confronto» (periodi dello stesso progetto che si sovrappongono, dominio, revisione, livello
  richiesto, perimetro, tipo e livello degli esercizi somministrati, versioni delle definizioni, del Reviewer, delle regole di
  avanzamento, della policy di memoria FSRS con cui ogni evidenza è stata pianificata (V14), del motore, configurazioni dei modelli di
  Reviewer, generatore e risolutore degli esercizi, copia del repository) e la frase che il confronto è descrittivo, non una prova
  causale né una certificazione. Una nota fissa dice che i conteggi di ogni periodo riflettono le evidenze valide oggi: una contestazione
  o una cancellazione successiva alla fine del periodo li cambia. Dopo un errore il confronto precedente sparisce.

API del confronto: `GET /api/projects/:id/progress-comparison?firstFrom&firstTo&secondFrom&secondTo[&secondProjectId]`, solo per il titolare
(un altro account, amministratori compresi, riceve 404). Date mancanti o non valide: 400 `invalid_period`; un periodo che finisce prima di
iniziare: 400 `inverted_period`; un periodo più lungo del massimo: 400 `unsupported_period`. Risponde `{ first, second, comparability: { directlyComparable, differences[] },
interpretation }`: `first` e `second` sono le letture personali di `GET /api/projects/:id/progress-reading` sui due periodi, con `projectId`,
`domain` e `readTogether { velocity, recall }`; ogni differenza ha `dimension`, i valori dei due periodi e il testo. Il confronto
(`compareProgressReadings` in `packages/engine`) legge il contesto conservato dalle letture e non ricalcola nessuna misura. SDK: `getProgressComparison`
(schema `ProgressComparisonSchema`) e `getProgressReading` (schema `PersonalProgressReadingSchema`, in `packages/contract/src/progress-reading.ts`).

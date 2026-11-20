---
title: Storico ricercabile e domande aperte (T17)
lastUpdated: 2026-11-20
knowledge:
  - observed
---

# Storico ricercabile e domande aperte

## Strumenti interni del Tutor

`list_sessions`, `search_history` e `read_history` (`HISTORY_TUTOR_TOOLS`, `packages/llm/src/tutor-tools.ts`) sono strumenti interni di sola lettura: li riceve soltanto il Tutor (`apps/web/src/lib/tutor-conversation.ts`), mai un generatore, e ognuno conta nel tetto di letture del turno (5; 15 con repository) come `read_node`. La logica è in `packages/db/src/history-tools.ts`.

- `scope`: `project` (predefinito), `all` o l'ID di un progetto. Raggiunge soltanto progetti dello stesso account; il progetto corrente sempre, gli altri solo se non archiviati e non esclusi con «Escludi dalla ricerca dagli altri progetti» (R06), anche per ID. Una sessione o un progetto non raggiungibili rispondono con lo stesso errore di quelli inesistenti.
- `search_history`: ricerca testuale Postgres (`to_tsvector('italian', text)`, indice GIN parziale), per rilevanza e poi recenza; filtri `from`/`to` (giorni ISO in UTC, `to` include l'intero giorno); estratto di circa 300 caratteri attorno al primo termine trovato. Predefinito 10 risultati.
- `read_history`: ultime 20 voci della sessione, oppure quelle prima (`before`) o dopo (`after`) il `seq` di una voce; la risposta dà `earlier`/`later` per proseguire. Il cursore di una voce trovata da `search_history` è il suo `seq`.
- `list_sessions`: sessioni recenti (la più recente per prima) con progetto, nodo, inizio e fine, numero di messaggi e riassunto di continuità (senza le righe degli allegati citati).
- Limiti (`history.*` in `config/limits.json`): predefiniti e massimi per ogni chiamata, caratteri dell'estratto.

Visibilità: soltanto voci consegnate e non interrotte (quelle che il Tutor vede nel contesto); esiti mostrati come etichetta, target e livello, mai soluzione, criteri o risposta di riferimento; nessuna voce solo-interfaccia o statistica. Gli allegati compaiono per nome (o segnaposto «archiviato/cancellato») nel progetto corrente e come `[fonte del progetto «X» (nodo N): allegato|repository]` negli altri, così come le letture di fonti dei turni.

Le letture non toccano evidenze, progresso, padronanza, memoria o disponibilità. Registrano solo `tutor_turns.read_sources` (etichetta `storico:…`, mostrata come «Sto leggendo…») e il risultato in `confirmed_reads` con il marcatore `history`: la cancellazione mirata (sessione o progetto) li rimuove da tutti i turni dell'account (`eraseHistoryCopies`).

## Log paginato e domande aperte

`readConversation` restituisce le ultime 50 voci (`CONVERSATION_PAGE_ENTRIES`) con `olderCursor` (il `seq` della più vecchia) quando ce ne sono di precedenti; lo stesso vale per gli eventi `conversation_updated`. `GET /api/projects/:id/conversation?sessionId&before[&limit]` (SDK `getConversationPage`) legge la pagina precedente. Il contesto del Tutor legge sempre tutto il log (`'all'`).

Una domanda del Tutor (`ask`) è aperta (`open: true` sulla voce) se nessuna voce le risponde e la conversazione è andata oltre: una voce successiva del Tutor la supera, la sessione è stata ripresa dopo di lei o non è più attiva. Il messaggio del learner si collega da solo all'ultima domanda senza risposta; «Rispondi» sceglie esplicitamente una domanda aperta più vecchia. «Rispondi» invia `replyToEntryId`: il server lo accetta solo per una domanda ancora aperta della sessione attiva e lo salva come `reply_to_entry_id`. Nessun promemoria né contatore.

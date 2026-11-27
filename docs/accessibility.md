# Accessibilità dei flussi

Cosa i test automatici verificano nei flussi delle fonti (repository, letture del Tutor, allegati) e della vista tester, e cosa resta da
verificare a mano. Non è una dichiarazione di conformità.

## Verificato dai test automatici

`tests/G22-acceptance.test.ts`, con colori forzati, movimento ridotto e ogni colore della pagina appiattito su uno solo:

- importazione, «Annulla», filtro del resoconto e «Aggiorna» si completano con la sola tastiera (Tab, Maiuscolo+Tab, Invio; il motivo
  del resoconto si sceglie con Freccia giù, un tasto alla volta); l’importazione a 360 px non è provata dall’interfaccia (nel test a
  schermo stretto il repository è importato dall’API);
- ogni nodo interattivo dell’albero accessibile ha un nome e un `data-testid` stabile, anche durante l’importazione, dopo «Aggiorna», nel
  visore del codice, nello studio con gli allegati e col pannello QA;
- stati ed esiti sono frasi in regioni `role="status"` («Importazione del repository in corso.», «Annullata dal learner.»,
  «main: da <commit> a <commit>»), mai solo colore o animazione; lo stato di un allegato è una parola («archiviato»);
- a 360 px la pagina non scorre in orizzontale: il codice scorre nel proprio riquadro (`repository-file-code`, nome «Codice di <percorso>»),
  che entra nel giro del Tab solo quando le righe debordano e allora scorre con le frecce; l’ancora `#L<n>` di una riga citata la porta
  nella vista;
- la risposta del Tutor arriva in una regione `aria-live="polite"`; le letture sono un `details` («Ha letto N fonte/i») apribile da
  tastiera con l’elenco dei percorsi.

Regioni live della vista tester (`apps/web/app/qa-panel.tsx`): sono `role="status"` con un nome che dice di quale azione riportano
l’esito («Esito della copia», «Esito della simulazione», «Esito dell’orologio di prova», «Esito dell’azzeramento»). Se un lettore
annunci il nome della regione oltre al testo cambiato non è verificato: va controllato nella prova con screen reader. Le
sezioni «Simulazioni», «Orologio di prova» e «Azzeramento del progetto», con le loro regioni, esistono solo per un account di prova
(`simulations` della vista tester); un account reale con la vista tester accesa non le ha (`tests/I21-acceptance.test.ts`).

Lettura personale, confronto fra periodi e prerequisiti di apertura (`tests/I24-acceptance.test.ts`), con colori forzati e appiattiti e a
360 px: il confronto si compila e si invia con la sola tastiera, l’esito è una frase in `role="status"`, misure, finestre e differenze
sono frasi; ogni nodo interattivo della pagina del progetto e di `/admin` ha un nome e un `data-testid`; la pagina non scorre in
orizzontale.

## Prova con screen reader

Stato: **non eseguita** (registrato il 2026-11-27). In questo ambiente non c’è un lettore di schermo reale: l’albero accessibile
automatico dei test non sostituisce questa prova. La prova va eseguita a mano e registrata qui, sostituendo lo stato.

Configurazione prevista: NVDA (ultima versione stabile) con Firefox su Windows; in alternativa VoiceOver con Safari su macOS o Orca con
Firefox su Linux. Istanza di prova con un account di prova, un repository pubblico piccolo e una cartella `local:` con un file escluso.

Passi:

1. **Importazione.** Dalla scheda del progetto, raggiungere col Tab «URL HTTPS del repository», scrivere l’URL e il riferimento, premere
   Invio su «Importa». Atteso: annuncio di «Importazione del repository in corso.», poi dell’esito con il commit. Ripetere con un’origine
   lenta e premere «Annulla»: annuncio di «Annullata dal learner.».
2. **Resoconto.** Scegliere un motivo in «Motivo di esclusione» e caricare: l’elenco «Esclusioni del repository» è letto come lista con
   percorso e motivo.
3. **Aggiorna.** Premere «Aggiorna» nel gruppo «Aggiornamento del repository»: annuncio di «main: da <commit> a <commit>».
4. **Letture del Tutor.** Inviare un messaggio che porta il Tutor a leggere un file: la risposta è annunciata una volta; il riepilogo «Ha
   letto 1 fonte» si apre con Invio e legge il percorso.
5. **Consultazione del codice.** Aprire una citazione (`/projects/<id>/repository?path=…#L<n>`): il titolo è il percorso, il riquadro
   «Codice di <percorso>» si raggiunge col Tab, le righe sono lette in ordine con il loro numero, le frecce scorrono le righe lunghe.
6. **Allegati.** «Archivia <nome>», lettura dell’avviso nel gruppo «Archiviare <nome>», «Conferma archiviazione»: lo stato «archiviato» e
   «Ripristina <nome>» sono letti nella voce dell’allegato.
7. **Lettura personale.** Nella scheda del progetto, raggiungere la regione «Lettura personale per <argomento>»: misure con denominatore,
   «Padronanza corrente», «Ricordo osservato» e «Stima FSRS» sono letti come titoli e liste; le finestre vuote come «non valutabile, né
   zero né superata».
8. **Confronto fra periodi.** Nella regione «Confronto fra periodi per <argomento>», scrivere le quattro date nei campi etichettati e
   premere Invio su «Confronta»: annuncio dello stato («Confronto pronto: …»), poi le due frasi su velocità e ricordo e l’elenco
   «Differenze che limitano il confronto».
9. **Prerequisiti di apertura.** In `/admin`, la regione «Prerequisiti di apertura» è letta come lista, una voce per prerequisito con lo
   stato in parole; non ci sono controlli.

Registrazione (da compilare a prova eseguita): lettore e versione, browser e versione, sistema, data, esito per ciascun passo (letture,
importazioni, consultazione del codice, allegati, lettura personale, confronto fra periodi, prerequisiti di apertura), problemi trovati.

Esito: non eseguita.

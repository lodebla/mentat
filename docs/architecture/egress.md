---
title: Uscita di rete controllata
lastUpdated: 2026-12-29
knowledge:
  - decision
  - observed
---

# Uscita di rete controllata (`@mentat/egress`)

Unico modulo per ogni connessione verso indirizzi scelti da un modello o da un learner (dati dei grafici del Tutor, importazione Git, endpoint delle notifiche push).
Non contiene policy di prodotto.

## Cosa fa il modulo

- `classifyAddress(ip)`: ammette solo unicast globale.
  Blocca gli intervalli a uso speciale IANA (loopback, privati, link-local e `169.254.169.254`, CGNAT, documentazione, benchmark, multicast, riservati; in IPv6 tutto ciò che è fuori da `2000::/3` più i blocchi speciali interni) e controlla l'IPv4 contenuto in indirizzi mappati (`::ffff:0:0/96`), NAT64 (`64:ff9b::/96`) e 6to4 (`2002::/16`).
- `approveUrl(url, options)`: solo `https`, niente credenziali, porta ammessa (default solo 443), policy di host del consumatore, IP letterali normalizzati (decimali, esadecimali, ottali, abbreviati) e **tutti** gli A/AAAA verificati: un solo indirizzo bloccato rifiuta l'host.
  Restituisce gli IP verificati.
- `egressGet(url, request)`: GET all'IP verificato con TLS sul nome (nessuna seconda risoluzione, nessun agent o proxy), redirect seguiti a mano fino a 3, ciascuno con `approveUrl` da capo; `https → http` rifiutato.
  Rimuove `Cookie`/`Referer`, `User-Agent` fisso `Mentat`.
  Il corpo è lo stream grezzo.
- Più indirizzi verificati per lo stesso host: `egressRequest` li prova in ordine.
  Con `addressFallback: 'any_error'` (default, richieste idempotenti come i dati dei grafici) passa al successivo dopo qualunque errore; con `'before_connection'` solo finché nessuna connessione TLS è stata stabilita, così una richiesta da non ripetere non parte mai due volte.
- Errori: `EgressError` con `code` stabile, `url` e, per i redirect, `location`; un `connect_failed` porta la causa e `connected` (se una connessione è stata stabilita, la richiesta può essere arrivata).

## Cosa resta al consumatore

- `hostPolicy(url, { hop, previous })`: lista dei siti ammessi (Tutor), stop ai redirect verso un altro host (Git), host interni autorizzati con `allowNonPublicAddresses` e `allowedPorts` (Git self-hosted).
- `headers(url, context)`: valutate a ogni passaggio, così un token resta legato all'origine esatta.
- Limiti di tempo (`signal`), dimensione, decompressione e formato del contenuto.
- Git non passa da `egressGet`: l'importatore chiama `approveUrl` e fissa l'IP restituito nella connessione di git, senza reimplementare il controllo.

## Ricerca web del Tutor

Il learner autorizza per progetto l’origine HTTPS configurata con `MENTAT_WEB_SEARCH_ORIGIN`. Il server web può inviare a `/search` una POST SearXNG con una breve ricerca e i filtri. Non segue redirect, accetta solo JSON non compresso fino a 512 KiB e interrompe la ricerca entro 5 s, compresi DNS e verifica degli indirizzi dei risultati. Le pagine non vengono scaricate: il browser le apre solo se il learner segue un link. Il controllo DNS non garantisce il contenuto o gli indirizzi futuri della pagina. Un segnalibro non autorizza nuove richieste.

Per il testo della query il server usa solo le parole pubbliche del consenso attivo, nell’ordine autorizzato. Il Tutor ne seleziona un sottoinsieme; non può aggiungere parole da un messaggio, un file o lo storico. Se ne propone altre, non parte alcuna richiesta. I filtri riguardano lingua, formato e attualità. L’autorizzazione riguarda l’istanza SearXNG e i suoi inoltri, non identifica singolarmente i motori a valle. Revoca e ripristino eliminano l’elenco attivo.

Una revoca già confermata invalida anche gli strumenti offerti prima di un nuovo consenso. Se la preferenza è in modifica, la ricerca non resta in coda. Se la ricerca è già in corso, la revoca attende la fine della lettura e ferma gli invii successivi. La POST può passare a un secondo indirizzo verificato solo se non è stata stabilita una connessione TLS con il primo. La perdita della risposta non autorizza una ripetizione. La chat conserva i link per la persona; nelle schede passate al Tutor, anche ai turni successivi, restano solo i metadati senza URL.

Per i link salvati, anche quando la ricerca web è disattivata, la ricerca automatica nel Notebook distingue la scheda da un documento. Il modello riceve titolo, indicazione che la pagina non è stata importata ed eventuale nota personale pertinente. Non riceve l’estratto che contiene l’indirizzo; gli indirizzi HTTP(S) nel titolo e nella nota di questa scheda sono omessi. L’originale e la posizione esatta della nota restano nella copia della persona. Questo non filtra ciò che scrivi o selezioni esplicitamente per inviarlo in chat, né gli altri documenti importati.

## Dati dei grafici (T22)

- Il generatore di artefatti può indicare `dataSource {url, format: csv|json}` invece di scrivere i valori.
  Li scarica solo il worker (`apps/worker/src/chart-data.ts`), una volta, con `chartDataPolicy` a ogni passaggio: `MENTAT_CHART_DATA_ENABLED=false` li disattiva, `MENTAT_CHART_DATA_HOSTS` limita i siti (anche dopo un redirect).
  Il browser non contatta mai la fonte: vede la copia incorporata nella specifica e, sotto il grafico, data e URL come testo.
- Limiti: 10 s in tutto (DNS compreso), 1 MB dopo la decompressione, solo `200`, UTF-8; CSV con intestazione e righe complete, JSON array di record con profondità al massimo 8, poi le regole dei grafici del T09 (righe, testo, mark).
- Un rifiuto è un errore del tentativo (`data_source_<motivo>`): il generatore riceve il motivo e ha i suoi 3 tentativi, poi resta la sostituzione testuale.
- «Aggiorna dati» (`refresh_artifact_data`, coda degli artefatti) riscarica, confronta lo SHA-256 dei byte e pubblica tutto o niente: nuova versione con la stessa specifica e i nuovi dati, nuova descrizione del generatore.
  Le versioni precedenti restano in `static_artifact_versions`; versioni e copie vanno via con la sessione, il progetto e l'account.
- In self-hosting conviene comunque un firewall di uscita per il solo worker (solo `443` verso Internet, niente reti interne): è una seconda difesa, non sostituisce i controlli del modulo.

## Notifiche push (V08, FIXV08)

- L'endpoint di una sottoscrizione push lo sceglie il browser del learner.
  `approvePushEndpoint` lo controlla alla registrazione (comando `set_push_subscription`, nel web) e il worker consegna solo con `egressRequest` POST (`apps/worker/src/web-push.ts`): `https`, porta 443, indirizzi pubblici, IP fissato.
  `pushEndpointPolicy` rifiuta ogni redirect (un servizio push non ne fa: l'autorizzazione VAPID non arriva mai a un altro host) e, se `MENTAT_PUSH_ENDPOINT_ORIGINS` è configurata, le origini non elencate.
- Il worker push usa `addressFallback: 'before_connection'`: una notifica già partita su un indirizzo non si ripete su un altro dello stesso servizio.
  È un fallimento certo solo un `connect_failed` con `connected: false` e causa di connessione (rifiutata, rete o host irraggiungibili); ogni altro errore dopo una connessione resta incerto.

## Test

I sostituti stanno solo al confine di sistema: `resolver` (DNS copionato) e `dialer` (porta la connessione verso l'IP pubblico già verificato a un'origine TLS locale).
I controlli girano invariati su ciò che il DNS risponde; in produzione i default sono il DNS e il TLS di sistema e nessuna opzione rende «pubblico» un indirizzo interno salvo l'autorizzazione esplicita del consumatore.

In modalità di test (`MENTAT_TEST_MODE=1`) e solo lì, `testEgressBoundary` (web e worker) legge `MENTAT_TEST_DNS_SERVER` (`host:porta` di un DNS copionato) e `MENTAT_TEST_EGRESS_ROUTES` (`{"ip:443":"127.0.0.1:porta"}`): sostituiscono il risolutore e la connessione, mai i controlli su indirizzo, porta, TLS, redirect e limiti.
Nei test d'integrazione `createTestHttpsOrigin` (`@mentat/testing`) crea l'origine TLS locale, il DNS e il certificato, passati ai processi con l'opzione `egress` di `createTestEnvironment`.
Il ponte Git dell'importatore (`startGitBridge`) usa lo stesso confine per impostazione (G21), come grafici e push: un'importazione HTTPS si prova da API con un nome pubblico o un host interno risolti dal DNS di test.
Il ponte ascolta su 127.0.0.1 e serve solo le richieste che portano il suo segreto (A-BRIDGE): `startGitBridge` e `startLocalGitBridge` creano ciascuno un valore casuale di 256 bit, tenuto solo in memoria e morto alla chiusura, e rispondono 403 senza corpo, prima di contattare l'origine e senza toccare l'importazione, a ogni richiesta il cui `Authorization` non è `Bearer <segreto>`.
L'importazione lo passa a `git ls-remote`/`git fetch` come `http.<URL del ponte>.extraHeader` nelle variabili `GIT_CONFIG_*` dell'ambiente del processo (Git 2.31 o successivo): limitato all'URL del ponte, non accompagna nessun'altra richiesta HTTP dello stesso `git`; e non sta nell'URL, che è un argomento di `git` visibile a ogni utente in `ps` e `/proc/<pid>/cmdline` e stampato da `GIT_TRACE`.
L'ambiente è leggibile solo dallo stesso utente, e `GIT_TRACE_CURL` oscura `Authorization`.
Il segreto non entra in messaggi d'errore, log o righe del database.
Il ponte non lascia che l'origine indichi a Git un altro indirizzo da cui scaricare (PACKURI).
Nel protocollo v2, che l'importazione usa perché serve anche un commit non pubblicizzato da un server Git predefinito (G17), Git 2.39 accetta nella risposta a `fetch` una sezione `packfile-uris` anche se non l'ha chiesta e scarica da sé ogni URL indicato con `git http-fetch` e il DNS di sistema, fuori dal ponte e da questo confine.
Per ogni richiesta a `git-upload-pack` il cui corpo (decompresso se Git lo ha compresso) è un comando v2 diverso da `ls-refs`, `startGitBridge` legge le intestazioni di sezione della risposta mentre la inoltra e lascia passare solo `acknowledgments`, `shallow-info`, `wanted-refs` e `packfile`, l'ultima, dopo la quale c'è solo il pacchetto; un'altra sezione o un pacchetto malformato interrompe l'importazione con `repository_unavailable` prima che quel pacchetto arrivi a Git.
Un flush non chiude la lettura: Git 2.39 accetta una `shallow-info` chiusa da un flush e legge ancora le sezioni seguenti, quindi dopo un flush come dopo un delimitatore il pacchetto successivo è letto come intestazione; un giro di negoziazione che finisce con un flush senza `packfile` non ha altri pacchetti e passa.
L'elenco ammesso, non quello vietato, copre anche le sezioni che versioni future di Git aggiungessero.
Il protocollo v0 non ha sezioni che portino un URL, e un'origine non può imporre il v2 a un client che non l'ha chiesto.
Le altre vie con cui Git potrebbe uscire dal ponte restano chiuse dall'ambiente di `gitEnvironment`: `http.followRedirects=false` spegne i redirect e gli `http-alternates` del protocollo «dumb», che il `fetch` superficiale comunque rifiuta; proxy, `url.<base>.insteadOf` e `fetch.uriProtocols` verrebbero solo da una configurazione che l'importazione non legge (né di sistema né globale, repository creato da lei) o da variabili `*_proxy` che l'ambiente non passa; il `fetch` passa `--no-recurse-submodules`; in Git 2.39 `bundle-uri` è solo un'opzione di `git clone`, e `fetch` non lo chiede nemmeno se l'origine lo annuncia.
Prove: `apps/worker/src/repository-bridge-auth.test.ts` (un'origine reale che aggiunge la sezione prima di `packfile` o dopo una `shallow-info` chiusa da un flush, e un secondo server che non riceve nulla; un giro di negoziazione chiuso da un flush; un'importazione v2 normale che riesce).

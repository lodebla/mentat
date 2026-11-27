# Matrice di sicurezza

Una riga per superficie o minaccia, con il comportamento atteso e le prove che lo esercitano. Formato verificato da
`tests/G22-security-matrix.test.ts`:

- una prova si cita come `<file>.test.ts › <titolo esatto del test>`; più prove nella stessa cella sono separate da `<br>`;
- ogni prova citata esiste con quel titolo, in un file che non sostituisce moduli interni (`vi.mock`, `vi.spyOn`);
- «coperta» solo con almeno una prova; «non coperta» senza prove: la riga dice il limite, non lo nasconde;
- la tabella «Rotte HTTP» elenca ogni rotta del prodotto (API e pagine di `apps/web/app`), una riga per metodo, e nessuna rotta che non
  esiste: una rotta nuova senza riga fa fallire il test. L’accesso dichiarato (`pubblica`, `sessione`, `amministratore`) è provato sul
  server reale: senza sessione 401 (le pagine riservate rimandano al login), con la sessione di un learner 403 sulle rotte
  dell’amministratore.

Sostituti ammessi nelle prove: provider pi-ai, orologio e origini Git/HTTP/DNS controllate. Database, web e worker sono reali. La
matrice non è una dichiarazione di conformità.

## Controlli

| Controllo | Minaccia | Comportamento atteso | Stato | Prove |
| --- | --- | --- | --- | --- |
| Schemi degli URL | Un’importazione con http, git, ssh, file o ftp raggiunge origini non cifrate o locali | 400 «Only HTTPS repository URLs are allowed.» prima di accodare | coperta | tests/G22-acceptance.test.ts › matrice API su flussi reali: schemi, credenziali nell’URL, DNS e redirect, origine del token, isolamento locale, symlink, percorsi anomali, codifiche, LFS, limiti e annullamento |
| Credenziali nell’URL | Un token scritto nell’URL finisce in database, log o richieste | 400 prima di salvare o accodare, nessuna richiesta all’origine col token | coperta | tests/G22-acceptance.test.ts › matrice API su flussi reali: schemi, credenziali nell’URL, DNS e redirect, origine del token, isolamento locale, symlink, percorsi anomali, codifiche, LFS, limiti e annullamento |
| DNS verso indirizzi privati | Un nome pubblico che risolve a un indirizzo privato o di metadati raggiunge la rete interna | Il worker risolve e blocca: `address_blocked`, nessuna richiesta all’host | coperta | tests/G22-acceptance.test.ts › matrice API su flussi reali: schemi, credenziali nell’URL, DNS e redirect, origine del token, isolamento locale, symlink, percorsi anomali, codifiche, LFS, limiti e annullamento<br>tests/repository-import.test.ts › blocks a repository resolving to a forbidden address at the worker boundary<br>tests/repository-import.test.ts › refuses an intranet host when no internal Git host is configured |
| Redirect verso un altro host | Un redirect porta il token su un altro host o porta | `redirect_required` col nuovo URL da confermare, token mai inoltrato | coperta | tests/G22-acceptance.test.ts › matrice API su flussi reali: schemi, credenziali nell’URL, DNS e redirect, origine del token, isolamento locale, symlink, percorsi anomali, codifiche, LFS, limiti e annullamento<br>tests/repository-import.test.ts › never forwards a private token when a redirect changes port or host |
| Origine del token | Una credenziale salvata per un’origine viene inviata a un’altra, o collegata a una fonte altrui | Token inviato solo alla sua origine; collegamento a un progetto altrui 404 | coperta | tests/G22-acceptance.test.ts › matrice API su flussi reali: schemi, credenziali nell’URL, DNS e redirect, origine del token, isolamento locale, symlink, percorsi anomali, codifiche, LFS, limiti e annullamento<br>tests/repository-import.test.ts › does not link a Git credential to a source that the learner does not own<br>tests/repository-import.test.ts › imports a private source with its personal credential without exposing it in the snapshot |
| Isolamento locale | Una cartella `local:` esce dalla radice del learner o legge quella di un altro | 400 «Percorso locale non consentito.» o `local_repository_invalid`; elenco solo delle proprie cartelle | coperta | tests/G22-acceptance.test.ts › matrice API su flussi reali: schemi, credenziali nell’URL, DNS e redirect, origine del token, isolamento locale, symlink, percorsi anomali, codifiche, LFS, limiti e annullamento<br>tests/G07-local-import.test.ts › does not enumerate or import another learner’s folders<br>tests/G07-local-import.test.ts › lists only the authenticated learner directories without following symlinks |
| Symlink | Un link nel repository o una cartella-link porta fuori dalla copia | Alias interni letti sul bersaglio; esterni esclusi (`alias-outside-repository`); cartella-link rifiutata | coperta | tests/G22-acceptance.test.ts › matrice API su flussi reali: schemi, credenziali nell’URL, DNS e redirect, origine del token, isolamento locale, symlink, percorsi anomali, codifiche, LFS, limiti e annullamento<br>tests/G07-local-import.test.ts › rejects traversal and symlink escapes and reports non-Git directories |
| Percorsi anomali | Nomi con caratteri di controllo, non UTF-8, traversal o `.git` nella lettura dei file | Esclusi col motivo; lettura fuori dalla copia, di esclusi o di `.git` 404 | coperta | tests/G22-acceptance.test.ts › matrice API su flussi reali: schemi, credenziali nell’URL, DNS e redirect, origine del token, isolamento locale, symlink, percorsi anomali, codifiche, LFS, limiti e annullamento |
| Codifiche | Contenuti non UTF-8 o binari passati al modello | Esclusi come `non-utf8-content` o `binary` | coperta | tests/G22-acceptance.test.ts › matrice API su flussi reali: schemi, credenziali nell’URL, DNS e redirect, origine del token, isolamento locale, symlink, percorsi anomali, codifiche, LFS, limiti e annullamento |
| LFS | Puntatori LFS scambiati per contenuto, download LFS implicito | Esclusi come `lfs-pointer-not-downloaded`, nessun download | coperta | tests/G22-acceptance.test.ts › matrice API su flussi reali: schemi, credenziali nell’URL, DNS e redirect, origine del token, isolamento locale, symlink, percorsi anomali, codifiche, LFS, limiti e annullamento |
| Limiti di testo, trasferimento e silenzio | Repository enormi o origini mute esauriscono disco, memoria o worker | Limite per file, per repository (`repository_content_limit`), di trasferimento e di silenzio; nulla pubblicato | coperta | tests/G22-acceptance.test.ts › matrice API su flussi reali: schemi, credenziali nell’URL, DNS e redirect, origine del token, isolamento locale, symlink, percorsi anomali, codifiche, LFS, limiti e annullamento<br>tests/repository-import.test.ts › stops a silent Git server using the configured silence limit<br>tests/repository-import.test.ts › reports a configured transfer limit without suggesting exclusions<br>tests/G07-local-import.test.ts › enforces the configured transfer limit without publishing a partial copy<br>tests/G07-local-import.test.ts › applies the configured content limit to a local folder like a remote one |
| Annullamento | Un’importazione annullata pubblica comunque quando l’origine risponde | Stato `cancelled`, nessuna copia pubblicata dopo la risposta tardiva | coperta | tests/G22-acceptance.test.ts › matrice API su flussi reali: schemi, credenziali nell’URL, DNS e redirect, origine del token, isolamento locale, symlink, percorsi anomali, codifiche, LFS, limiti e annullamento<br>tests/G22-acceptance.test.ts › importazione, «Annulla», resoconto filtrato e «Aggiorna» con la sola tastiera, stati in parole e controlli con nome e identificativo stabile<br>tests/repository-import.test.ts › cancels a running import without publishing it and rejects concurrent imports |
| Accesso senza sessione | Una rotta riservata risponde senza sessione | 401 su ogni rotta riservata, rimando al login per le pagine riservate (tabella «Rotte HTTP») | coperta | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| Rotte dell’amministratore | Un learner usa configurazione, credenziali, segreti o stato dell’istanza | 403 a ogni sessione non amministratore | coperta | tests/G22-security-matrix.test.ts › ogni rotta dell’amministratore risponde 403 alla sessione di un learner |
| Isolamento fra account | Un learner (o l’amministratore) legge i progetti di un altro | Progetti altrui 404, mai elencati | coperta | tests/accounts.test.ts › creates learners without exposing their projects to each other or to the administrator |
| Cookie di sessione e tentativi di password | Furto o invio cross-site del cookie, password indovinata per tentativi | Cookie `HttpOnly; SameSite=Strict`, 429 dopo troppi tentativi | coperta | tests/accounts.test.ts › authenticates an unverified self-hosted account and limits repeated password attempts |
| Allegati confinati al progetto | Strumenti, storico o contenuto di un allegato raggiunti da un altro progetto | Ogni lettura filtrata per progetto e account | coperta | tests/G14-attachments.test.ts › confines attachments to their own project: tools, history and content endpoint |
| Segreti e codice fuori dal prodotto | Token, codice o allegati in API, SSE, vista QA, export o log | Mai presenti, anche dopo errori | coperta | tests/G21-acceptance.test.ts › export con allegati originali attivi e archiviati, senza i cancellati; repository solo come origine e commit; nessun accesso altrui; nessun segreto in API, SSE e QA<br>tests/G21-acceptance.test.ts › fonti locali e intranet private anche senza token: stesso avviso, fuori dal livello Contenuti; allegati mai inviati; pubblico senza codice; log senza codice né token anche dopo errori |
| Simulazioni senza scorciatoie di produzione | Un account reale arma guasti simulati del provider | 403 `simulation_not_allowed` fuori da un account di prova con vista tester attiva | coperta | tests/G22-acceptance.test.ts › matrice documentata con prove reali, prova con screen reader registrata, pannello di simulazione integrato senza scorciatoie |
| Richieste cross-site sulle rotte con sessione | Una pagina di un’altra origine invia comandi col cookie del learner | Affidato a `SameSite=Strict` sul cookie; nessun controllo dell’intestazione Origin | non coperta | non coperta |

## Rotte HTTP

Le pagine `pubblica` sono gusci che leggono i dati solo dalle API con sessione; le rotte pubbliche senza prova sono dette «non coperta».

| Rotta | Metodo | Accesso | Prove |
| --- | --- | --- | --- |
| / | GET | pubblica | non coperta |
| /account | GET | pubblica | non coperta |
| /admin | GET | pubblica | non coperta |
| /api/account/chatgpt-oauth | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/account/chatgpt-oauth/[loginId] | DELETE | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/account/chatgpt-oauth/[loginId] | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/account/chatgpt-oauth/[loginId] | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/account/credentials | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/account/credentials/[credentialId] | DELETE | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/account/dashboard | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/account/data-export | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/account/data-export/[exportId]/download | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/account/data-export/events | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/account/deletion | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/account/deletion/cancel | POST | pubblica | tests/F23-acceptance.test.ts › password e conferma, blocco immediato di accessi, SSE e commit; il risultato tardivo resta trattenuto e torna solo con l’annullamento |
| /api/account/git-credentials | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/account/git-credentials | PUT | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/account/git-credentials/[sourceId] | DELETE | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/account/notifications | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/account/password | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/account/provider-disclosures | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/account/provider-disclosures | PUT | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/account/provider-status | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/account/reminder-preferences | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/account/return-plan | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/account/security | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/account/sessions | DELETE | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/account/sessions/[sessionId] | DELETE | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/account/study-activity | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/account/test-clock | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/account/test-spend | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/account/tester-view | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/account/tester-view | PATCH | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/admin/accounts | GET | amministratore | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login<br>tests/G22-security-matrix.test.ts › ogni rotta dell’amministratore risponde 403 alla sessione di un learner |
| /api/admin/accounts | POST | amministratore | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login<br>tests/G22-security-matrix.test.ts › ogni rotta dell’amministratore risponde 403 alla sessione di un learner |
| /api/admin/accounts/[accountId] | PATCH | amministratore | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login<br>tests/G22-security-matrix.test.ts › ogni rotta dell’amministratore risponde 403 alla sessione di un learner |
| /api/admin/accounts/[accountId]/deletion | DELETE | amministratore | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login<br>tests/G22-security-matrix.test.ts › ogni rotta dell’amministratore risponde 403 alla sessione di un learner |
| /api/admin/accounts/[accountId]/deletion | POST | amministratore | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login<br>tests/G22-security-matrix.test.ts › ogni rotta dell’amministratore risponde 403 alla sessione di un learner |
| /api/admin/capabilities | GET | amministratore | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login<br>tests/G22-security-matrix.test.ts › ogni rotta dell’amministratore risponde 403 alla sessione di un learner |
| /api/admin/credentials | GET | amministratore | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login<br>tests/G22-security-matrix.test.ts › ogni rotta dell’amministratore risponde 403 alla sessione di un learner |
| /api/admin/credentials | PUT | amministratore | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login<br>tests/G22-security-matrix.test.ts › ogni rotta dell’amministratore risponde 403 alla sessione di un learner |
| /api/admin/credentials/[credentialId] | DELETE | amministratore | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login<br>tests/G22-security-matrix.test.ts › ogni rotta dell’amministratore risponde 403 alla sessione di un learner |
| /api/admin/diagnostics | GET | amministratore | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login<br>tests/G22-security-matrix.test.ts › ogni rotta dell’amministratore risponde 403 alla sessione di un learner |
| /api/admin/secrets | GET | amministratore | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login<br>tests/G22-security-matrix.test.ts › ogni rotta dell’amministratore risponde 403 alla sessione di un learner |
| /api/admin/secrets/recover | POST | amministratore | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login<br>tests/G22-security-matrix.test.ts › ogni rotta dell’amministratore risponde 403 alla sessione di un learner |
| /api/admin/secrets/rotate | POST | amministratore | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login<br>tests/G22-security-matrix.test.ts › ogni rotta dell’amministratore risponde 403 alla sessione di un learner |
| /api/admin/status | GET | amministratore | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login<br>tests/G22-security-matrix.test.ts › ogni rotta dell’amministratore risponde 403 alla sessione di un learner |
| /api/admin/telemetry-deletions | GET | amministratore | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login<br>tests/G22-security-matrix.test.ts › ogni rotta dell’amministratore risponde 403 alla sessione di un learner |
| /api/auth/bootstrap | POST | pubblica | tests/accounts.test.ts › serializes concurrent first-account creation even when each request has a different valid code |
| /api/auth/config | GET | pubblica | non coperta |
| /api/auth/login | POST | pubblica | tests/accounts.test.ts › authenticates an unverified self-hosted account and limits repeated password attempts |
| /api/auth/password-reset-requests | POST | pubblica | tests/accounts.test.ts › registers managed learners only after one-time email verification and safely recovers passwords |
| /api/auth/password-resets | POST | pubblica | tests/accounts.test.ts › registers managed learners only after one-time email verification and safely recovers passwords |
| /api/auth/register | POST | pubblica | tests/accounts.test.ts › registers managed learners only after one-time email verification and safely recovers passwords |
| /api/auth/session | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/auth/verification-requests | POST | pubblica | tests/accounts.test.ts › registers managed learners only after one-time email verification and safely recovers passwords |
| /api/auth/verify-email | POST | pubblica | tests/accounts.test.ts › registers managed learners only after one-time email verification and safely recovers passwords |
| /api/commands/advance_test_clock | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/commands/decline_return_plan | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/commands/present_return_plan | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/commands/request_account_deletion | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/commands/request_data_export | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/commands/request_telemetry_deletion | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/commands/reset_test_project | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/commands/save_return_plan | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/commands/set_push_subscription | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/commands/set_reminder_preferences | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/commands/set_review_duration | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/commands/simulate_provider_outcome | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/learn-mentat | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/learn-mentat/projects | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/models/configurations | GET | amministratore | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login<br>tests/G22-security-matrix.test.ts › ogni rotta dell’amministratore risponde 403 alla sessione di un learner |
| /api/models/configurations | POST | amministratore | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login<br>tests/G22-security-matrix.test.ts › ogni rotta dell’amministratore risponde 403 alla sessione di un learner |
| /api/models/verify | POST | amministratore | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login<br>tests/G22-security-matrix.test.ts › ogni rotta dell’amministratore risponde 403 alla sessione di un learner |
| /api/models/verify/[verificationId] | GET | amministratore | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login<br>tests/G22-security-matrix.test.ts › ogni rotta dell’amministratore risponde 403 alla sessione di un learner |
| /api/projects | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId] | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/archive-impact | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/artifacts/[artifactId]/versions/[version] | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/attachments/[attachmentId]/archive-impact | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/attachments/[attachmentId]/content | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/activate_session | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/administer_exercise | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/approve_roadmap | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/archive | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/archive_attachment | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/ask_exercise_clarification | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/cancel_repository_import | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/choose_pretest | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/close_exercise_difficulty | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/confirm_performances | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/confirm_roadmap_patch | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/contest_evaluation | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/continue_review | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/end_session | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/follow_installed_version | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/generate_roadmap | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/import_repository | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/next_node | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/next_review | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/prepare_exercise | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/propose_performances | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/record_artifact_interaction | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/refresh_artifact_data | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/rephrase_tutor_entry | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/request_roadmap_patch | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/request_test_out | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/reserve_review_budget | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/restore_attachment | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/retire_exercise_item | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/retry_exercise_evaluation | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/retry_item_replacement | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/retry_tutor | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/send_tutor_message | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/set_search_exclusion | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/start_quick_review | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/start_review | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/start_tutor | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/stop_pretest | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/stop_turn | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/submit_exercise_answer | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/commands/update_repository | POST | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/conversation | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/costs | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/events | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/events/history | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/exercises/[exerciseId] | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/memory | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/progress-reading | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/repository/files | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/repository/report | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/tester/elo | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/tester/elo-calibration | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/tester/memory | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/tester/operations | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/tester/pool-diagnostics | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/tester/preparations | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/tester/selections | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/tester/selections/[exerciseId] | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/tester/simulations | DELETE | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/tester/simulations | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/tester/trace | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/projects/[projectId]/tester/trace/download | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/push/configuration | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/repositories/local | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/review-plan | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/telemetry/preferences | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/telemetry/preferences | PUT | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/telemetry/sent | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/telemetry/sent/events | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /api/tester/reviewer-calibration | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /bootstrap | GET | pubblica | non coperta |
| /forgot-password | GET | pubblica | non coperta |
| /health | GET | pubblica | non coperta |
| /login | GET | pubblica | non coperta |
| /projects/[projectId]/repository | GET | sessione | tests/G22-security-matrix.test.ts › ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login |
| /ready | GET | pubblica | non coperta |
| /register | GET | pubblica | non coperta |
| /reset-password | GET | pubblica | non coperta |
| /telemetry | GET | pubblica | non coperta |
| /telemetry/sent | GET | pubblica | non coperta |
| /verify-email | GET | pubblica | non coperta |

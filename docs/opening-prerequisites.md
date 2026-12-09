---
title: Prerequisiti di apertura ad altri learner
lastUpdated: 2026-11-27
knowledge:
  - intent
---

# Prerequisiti di apertura ad altri learner

Fonte unica dei prerequisiti dichiarati prima di aprire Mentat ad altri learner (spec *Iterazione*, «Prerequisiti dichiarati prima
dell’apertura ad altri learner»; §17.4). La pagina `/admin` mostra questa tabella in sola lettura, nella regione «Prerequisiti di
apertura» (`GET /api/admin/opening-prerequisites`, SDK `getOpeningPrerequisites`, solo amministratore). Non è un sistema di gestione: nessun comando, API o pulsante cambia
uno stato, e nulla nel prodotto legge questi stati per abilitare qualcosa.

Nessuna soglia delle metriche abilita l’apertura: né i criteri operativi del Reviewer (100 risposte del dominio principale, QWK ≥ 0,70,
indulgenza media ≤ +0,15), né la ritenzione, né la velocità, né lo stato operativo dell’istanza (`GET /api/admin/status`). Un criterio
soddisfatto è un’informazione per la decisione dell’autore, non un’autorizzazione.

Stati ammessi: «non verificato», «in verifica», «verificato». La colonna «Evidenze» elenca il materiale disponibile nel repository su cui
una verifica potrà partire: descrive che cosa fa il codice e cosa i test automatici controllano, non è una verifica indipendente, legale
o di sicurezza, e da sola non rende mai «verificato» un prerequisito. «verificato» richiede nella colonna «Verifica» la data, chi ha
eseguito la verifica e il file dell’esito sotto `docs/evidence/`, nella forma `AAAA-MM-GG, chi, docs/evidence/<file>`, con il file
presente nel repository: senza, la pagina lo mostra come «non verificato». Nessun prerequisito è stato verificato finora.

| Prerequisito | Stato | Evidenze | Verifica |
| --- | --- | --- | --- |
| Basi giuridiche e conservazione (legittimo interesse per Diagnostica e Qualità nel servizio gestito; conservazione per la durata dell’account) | non verificato | Materiale: [telemetria e conservazione](architecture/telemetry.md), sezione backup e rimozione attiva di [sviluppo](development.md). Nessuna valutazione giuridica eseguita. | — |
| Minori (soglia dei 14 anni, contratti con 14–17enni, soglie degli altri paesi) | non verificato | Materiale: anno di nascita e rifiuto sotto i 14 anni nella registrazione managed ([sviluppo](development.md)). Nessuna valutazione giuridica eseguita. | — |
| Accordi e localizzazioni dei provider (sub-responsabili, preavviso dei cambi, trasferimenti fuori UE, schede precompilate) | non verificato | Nessuna: nessun accordo firmato né scheda verificata con un provider reale. | — |
| OAuth nel servizio gestito (adesione di OpenAI a Sign in with ChatGPT in un servizio a pagamento o remoto) | non verificato | Nessuna: il flusso OAuth è provato solo con un confine iniettato, mai con il provider reale ([sviluppo](development.md), «OAuth ChatGPT personale»). | — |
| Diritti dell’interessato e supporto (canale e tempi per esportazione e cancellazione mirata) | non verificato | Materiale: esportazione, cancellazione mirata e chiusura dell’account descritte in [sviluppo](development.md). Nessun canale di supporto né tempi definiti. | — |
| DPIA, se necessaria (valutazione d’impatto) | non verificato | Nessuna: la necessità di una DPIA non è stata valutata. | — |
| Sicurezza: verifica indipendente (cifratura dei segreti, redazione, isolamento fra account, ripristino con registro) | non verificato | Materiale: test automatici del repository su vault, redazione, isolamento e restore. Nessuna verifica indipendente; HTTPS, SMTP e immagine Docker di produzione e PostgreSQL 17 non provati in questo ambiente. | — |
| Reviewer e privacy: verifica indipendente del Reviewer sul set di riferimento, controlli tecnici e revisione della privacy | non verificato | Materiale: calibrazione del Reviewer con i 5 casi iniziali dell’autore (I17), che non sono il set valutato da persone. Nessuna revisione della privacy. | — |
| Marchio e uso presso istituzioni o aziende (verifica del marchio; verifica legale prima di vendere a scuole o aziende) | non verificato | Nessuna. | — |

Per cambiare uno stato si modifica questa tabella in un commit che aggiunge il file dell’esito in `docs/evidence/` e lo cita nella colonna
«Verifica»; la pagina `/admin` la rilegge a ogni apertura.

---
name: verify-mentat
description: "Guida Mentat nel browser come farebbe chi studia, con web, worker e database veri e un modello controllato. Usala dopo una modifica a chat, esercizi, mappa, Notebook o comandi, o quando serve una prova visibile di un comportamento."
---

# Verificare Mentat nel browser

La superficie principale è l’app web. Ogni percorso è una spec Playwright in `tests/e2e/`: la stessa che la CI ripete a ogni push. Scegli il percorso dalla [mappa](features/README.md).

## Avvio

Una volta per macchina, dalla radice: `bash scripts/cloud-setup.sh` (Node 24, Postgres 17, dipendenze, Chromium). Poi, a ogni nuova macchina riaccesa, `bash scripts/cloud-setup.sh --start`.

```sh
export MENTAT_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres
NEXT_DIST_DIR=.next-test-build-local NODE_ENV=production pnpm --filter @mentat/web build
```

Non c’è un server da lasciare acceso. Il runner crea per ogni spec database, chiavi, web e worker propri su porte libere, applica le migrazioni, aspetta che il web risponda e chiude tutto alla fine. Due esecuzioni possono quindi andare insieme. Rifai la build se cambia il codice del web.

## Controllo prima di iniziare

```sh
pnpm exec tsx -e "import { Client } from 'pg'; const c = new Client({ connectionString: process.env.MENTAT_TEST_DATABASE_URL }); await c.connect(); console.log((await c.query('show server_version')).rows[0]); await c.end()"
pnpm exec playwright --version && test -f apps/web/.next-test-build-local/BUILD_ID && echo pronto
```

Deve rispondere Postgres 17 e deve comparire `pronto`. Non guidare un’istanza che non hai avviato tu: quella pubblicata contiene il lavoro di persone reali.

## Guida

```sh
MENTAT_TEST_EVIDENCE=1 MENTAT_TEST_WEB_BUILD_DIR=.next-test-build-local pnpm -s test:e2e <file>.spec.ts
```

- Usa ruoli ARIA, nomi visibili e `data-testid`, mai coordinate.
- `openStudy` e `startProvider` (`tests/e2e/support/fixtb-study.ts`) portano un account nuovo fino alla chat, con un modello che risponde ciò che decide la spec. È l’unico confine simulato.
- Aspetta prima il fatto sul server con `expect.poll`, poi controlla la pagina.

## Prove

`test-results/<n>-<spec>/…/trace.zip` contiene azioni, pagina prima e dopo, rete e console. Si apre con `pnpm exec playwright show-trace <file>`. Controlla anche l’effetto: la riga nel database, il messaggio dopo un ricaricamento, o l’assenza di un comando inviato. Una schermata finale da sola non basta. Il comando successivo sovrascrive `test-results/`: copia altrove ciò che vuoi tenere.

## Pulizia

Il runner elimina database e processi che ha creato, anche dopo un errore. Togli la build con `rm -rf apps/web/.next-test-build-local`. `test-results/` resta.

## Un comportamento nuovo

Aggiungi una spec `tests/e2e/<ID>-<percorso>.spec.ts` e la sua riga nella mappa. Deve fallire sul codice di prima. Per tenere la mappa allineata usa `/maintain-verification-skill`.

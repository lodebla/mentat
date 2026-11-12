---
title: Uscita di rete controllata
lastUpdated: 2026-11-12
knowledge:
  - decision
  - observed
---

# Uscita di rete controllata (`@mentat/egress`)

Unico modulo per ogni connessione verso indirizzi scelti da un modello o da un learner (dati dei grafici del Tutor, importazione Git). Non contiene policy di prodotto.

## Cosa fa il modulo

- `classifyAddress(ip)`: ammette solo unicast globale. Blocca gli intervalli a uso speciale IANA (loopback, privati, link-local e `169.254.169.254`, CGNAT, documentazione, benchmark, multicast, riservati; in IPv6 tutto ciò che è fuori da `2000::/3` più i blocchi speciali interni) e controlla l'IPv4 contenuto in indirizzi mappati (`::ffff:0:0/96`), NAT64 (`64:ff9b::/96`) e 6to4 (`2002::/16`).
- `approveUrl(url, options)`: solo `https`, niente credenziali, porta ammessa (default solo 443), policy di host del consumatore, IP letterali normalizzati (decimali, esadecimali, ottali, abbreviati) e **tutti** gli A/AAAA verificati: un solo indirizzo bloccato rifiuta l'host. Restituisce gli IP verificati.
- `egressGet(url, request)`: GET all'IP verificato con TLS sul nome (nessuna seconda risoluzione, nessun agent o proxy), redirect seguiti a mano fino a 3, ciascuno con `approveUrl` da capo; `https → http` rifiutato. Rimuove `Cookie`/`Referer`, `User-Agent` fisso `Mentat`. Il corpo è lo stream grezzo.
- Errori: `EgressError` con `code` stabile, `url` e, per i redirect, `location`.

## Cosa resta al consumatore

- `hostPolicy(url, { hop, previous })`: lista dei siti ammessi (Tutor), stop ai redirect verso un altro host (Git), host interni autorizzati con `allowNonPublicAddresses` e `allowedPorts` (Git self-hosted).
- `headers(url, context)`: valutate a ogni passaggio, così un token resta legato all'origine esatta.
- Limiti di tempo (`signal`), dimensione, decompressione e formato del contenuto.
- Git non passa da `egressGet`: l'importatore chiama `approveUrl` e fissa l'IP restituito nella connessione di git, senza reimplementare il controllo.

## Test

I sostituti stanno solo al confine di sistema: `resolver` (DNS copionato) e `dialer` (porta la connessione verso l'IP pubblico già verificato a un'origine TLS locale). I controlli girano invariati su ciò che il DNS risponde; in produzione i default sono il DNS e il TLS di sistema e nessuna opzione rende «pubblico» un indirizzo interno salvo l'autorizzazione esplicita del consumatore.

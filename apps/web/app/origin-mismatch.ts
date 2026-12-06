import type { InstanceOrigin } from '@mentat/contract';

/**
 * ORIGIN: the sentence that names the address in the browser, the ones the server accepts and the remedy, when the origin check would
 * refuse the requests of this page (a proxy that does not keep Host, without `MENTAT_PUBLIC_URL`); null when they match, or when the
 * server does not say which ones it accepts.
 */
export function originMismatch(origin: InstanceOrigin | undefined, browserOrigin: string): string | null {
  if (!origin || origin.accepted.includes(browserOrigin)) return null;
  return `Il browser è su ${browserOrigin}, ma il server si aspetta ${origin.accepted.join(' o ') || 'un indirizzo che non sa calcolare'}: `
    + 'le richieste di questa pagina sarebbero rifiutate. '
    + `Imposta MENTAT_PUBLIC_URL=${browserOrigin} nell’ambiente del server, oppure fai inoltrare al proxy l’host originale, porta compresa `
    + '(intestazione Host; in nginx proxy_set_header Host $http_host).';
}

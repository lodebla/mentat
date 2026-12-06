/** The origin (scheme, host, port) of an HTTP(S) address; null for anything else, an empty or missing value included. */
export function originOf(text: string | undefined | null): string | null {
  if (!text) return null;
  try {
    const url = new URL(text);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * The origins the instance accepts as its own on a request that reached it with this `Host`: the one of `MENTAT_PUBLIC_URL` (ignored when
 * it is not an HTTP(S) address), then the `Host` in http and in https. No forwarded header (`X-Forwarded-Host`, `Forwarded`) counts: a
 * client sets them freely.
 */
export function acceptedOrigins(host: string | undefined, publicUrl: string | undefined): string[] {
  const candidates = [originOf(publicUrl), host ? originOf(`http://${host}`) : null, host ? originOf(`https://${host}`) : null];
  return [...new Set(candidates.filter((origin): origin is string => origin !== null))];
}

/** ORIGIN: the line of `mentat status` that says which origin the server expects and where it comes from, from its `MENTAT_PUBLIC_URL`. */
export function describeExpectedOrigin(publicUrl: string | undefined): string {
  const origin = originOf(publicUrl);
  if (origin !== null) return `Origine attesa dal server: ${origin} (da MENTAT_PUBLIC_URL)`;
  const unset = publicUrl?.trim() ? 'MENTAT_PUBLIC_URL non è un indirizzo HTTP(S) e viene ignorato' : 'MENTAT_PUBLIC_URL non è impostato';
  return `Origine attesa dal server: quella della richiesta (l’host dell’intestazione Host, in http o https); ${unset}`;
}

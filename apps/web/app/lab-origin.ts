const LOOPBACK = new Set(['localhost', '127.0.0.1']);

/** Only an exact HTTPS origin on a separate hostname, or the two loopback hosts in local tests. */
export function labOrigin(raw = document.body.dataset.labOrigin, hostname = window.location.hostname): string | null {
  if (!raw) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  const here = hostname.replace(/\.$/, '');
  if (url.origin !== raw || url.hostname.replace(/\.$/, '') === here) return null;
  if (url.protocol === 'https:') return raw;
  return url.protocol === 'http:' && LOOPBACK.has(url.hostname) && LOOPBACK.has(here) ? raw : null;
}

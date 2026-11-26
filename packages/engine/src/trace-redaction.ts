/**
 * I21: the redaction of every text a technical surface keeps or shows (the Tutor's turn trace, its download): secrets never leave the
 * server. Known values (the API key and the endpoint of the invocation, with the endpoint's origin and host) are replaced wherever they
 * appear; recognizable shapes are replaced even when unknown: Bearer tokens, authorization and cookie headers, passwords, tokens and keys
 * in `name=value` or `"name": "value"` form, provider and Git access tokens, and the credentials embedded in a URL.
 */
export const REDACTED = '[redatto]';

/** Shorter known values are not replaced: they would match ordinary text. */
const MIN_KNOWN_LENGTH = 6;

const SHAPES: readonly RegExp[] = [
  // `Authorization: Bearer …`, `Bearer …` alone; the scheme goes too, so not even the kind of header is left behind.
  /\b(?:authorization|proxy-authorization)\s*[:=]\s*(?:bearer|basic|token)?\s*[^\s"',;]+/gi,
  /\bbearer\s+[^\s"',;]+/gi,
  /\b(?:set-)?cookie\s*[:=]\s*[^\n"]+/gi,
  // `password=…`, `"apiKey": "…"`, `token: …`, `secret=…`, `client_secret=…`.
  /\b([a-z_-]*(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|credential)s?)("?\s*[:=]\s*"?)[^\s"',;&{}[\]]+/gi,
  // Provider and Git access tokens.
  /\bsk-[A-Za-z0-9_-]{6,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
];
/** `scheme://user:password@host`, `scheme://token@host`: the credentials of a URL (a Git remote, an endpoint). */
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:"']+(?::[^\s/@"']*)?@/gi;

function escape(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The forms in which a known secret may appear: itself and, for a URL, its origin and its host with the port. */
function knownForms(secret: string): string[] {
  const forms = [secret];
  try {
    const url = new URL(secret);
    if (url.host) forms.push(url.origin, url.host);
  } catch { /* not a URL */ }
  return forms.filter((form) => form.length >= MIN_KNOWN_LENGTH);
}

export function redactSecrets(text: string, known: readonly (string | null | undefined)[] = []): string {
  let redacted = text;
  const forms = known.flatMap((secret) => (secret ? knownForms(secret.trim()) : [])).sort((left, right) => right.length - left.length);
  for (const form of forms) redacted = redacted.replace(new RegExp(escape(form), 'g'), REDACTED);
  redacted = redacted.replace(URL_CREDENTIALS, `$1${REDACTED}@`);
  for (const shape of SHAPES) {
    redacted = redacted.replace(shape, (match: string, name?: string, separator?: string) => (
      typeof name === 'string' && typeof separator === 'string' ? `${name}${separator}${REDACTED}` : REDACTED
    ));
  }
  return redacted;
}

/** Hides each of the given texts (a solution, a criterion, an answer) wherever it appears, with the given placeholder. */
export function hideTexts(text: string, hidden: readonly string[], placeholder: string): string {
  let result = text;
  for (const value of [...hidden].filter((entry) => entry.trim().length >= MIN_KNOWN_LENGTH).sort((left, right) => right.length - left.length)) {
    result = result.split(value).join(placeholder);
  }
  return result;
}

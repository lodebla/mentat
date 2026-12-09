import { describe, expect, it } from 'vitest';
import { acceptedOrigins, describeExpectedOrigin } from './instance-origin';

describe('the origin the server expects', () => {
  it('ignores a MENTAT_PUBLIC_URL that is not an HTTP(S) address, as the origin check does, and says so in mentat status', () => {
    for (const invalid of ['mentat.example.org', 'ftp://mentat.example.org', 'not a url']) {
      expect(acceptedOrigins('mentat.example.org', invalid)).toEqual(['http://mentat.example.org', 'https://mentat.example.org']);
      expect(describeExpectedOrigin(invalid)).toBe('Origine attesa dal server: quella della richiesta (l’host dell’intestazione Host, in http o https); '
        + 'MENTAT_PUBLIC_URL non è un indirizzo HTTP(S) e viene ignorato');
    }
    for (const unset of [undefined, '', '   ']) {
      expect(acceptedOrigins('mentat.example.org', unset)).toEqual(['http://mentat.example.org', 'https://mentat.example.org']);
      expect(describeExpectedOrigin(unset)).toContain('MENTAT_PUBLIC_URL non è impostato');
    }
    expect(describeExpectedOrigin(' https://mentat.example.org:8443/mentat/ ')).toBe('Origine attesa dal server: https://mentat.example.org:8443 (da MENTAT_PUBLIC_URL)');
  });

  it('accepts nothing without a Host and a MENTAT_PUBLIC_URL', () => {
    expect(acceptedOrigins(undefined, undefined)).toEqual([]);
  });
});

import { describe, expect, it } from 'vitest';
import { parseCommand } from './release-verification';

const args = ['--email', 'qa@example.test', '--commit', 'a'.repeat(40), '--model', 'controlled', '--password-stdin'];

describe('verify-release base URL', () => {
  it('reads an empty MENTAT_PUBLIC_URL as unset, and uses a set one', () => {
    for (const unset of [{}, { MENTAT_PUBLIC_URL: '' }, { MENTAT_PUBLIC_URL: '  ' }]) expect(parseCommand(args, unset).baseUrl).toBe('http://127.0.0.1:3000');
    expect(parseCommand(args, { MENTAT_PUBLIC_URL: 'https://mentat.example.org' }).baseUrl).toBe('https://mentat.example.org');
    expect(parseCommand([...args, '--base-url', 'http://127.0.0.1:4000'], { MENTAT_PUBLIC_URL: 'https://mentat.example.org' }).baseUrl).toBe('http://127.0.0.1:4000');
  });
});

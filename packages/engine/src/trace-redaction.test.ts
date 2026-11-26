import { describe, expect, it } from 'vitest';
import { REDACTED, redactSecrets } from './trace-redaction';

describe('I21: redaction of the technical surfaces', () => {
  it('replaces the known secrets of the invocation, and the endpoint by its origin and host too', () => {
    const endpoint = 'http://10.1.2.3:8123/v1';
    const text = `POST ${endpoint}/chat/completions with sk-live-abcdef0123 failed: connect ECONNREFUSED 10.1.2.3:8123 (http://10.1.2.3:8123)`;
    const redacted = redactSecrets(text, ['sk-live-abcdef0123', endpoint]);
    for (const secret of ['sk-live-abcdef0123', endpoint, 'http://10.1.2.3:8123', '10.1.2.3:8123']) expect(redacted).not.toContain(secret);
    expect(redacted).toContain(REDACTED);
  });

  it('recognizes API keys, Bearer tokens, cookies, passwords and Git credentials it was not told about', () => {
    const samples: [string, string][] = [
      ['Authorization: Bearer abc.def-ghi', 'abc.def-ghi'],
      ['header bearer eyJhbGciOi.payload.sig sent', 'eyJhbGciOi'],
      ['cookie: mentat_session=0123456789abcdef; Path=/', '0123456789abcdef'],
      ['Set-Cookie: mentat_session=zyx987654321', 'zyx987654321'],
      ['{"password":"a-long-learner-password"}', 'a-long-learner-password'],
      ['password=hunter2hunter2&user=ada', 'hunter2hunter2'],
      ['"apiKey": "k-123456789"', 'k-123456789'],
      ['the key sk-proj-1234567890abcdef leaked', 'sk-proj-1234567890abcdef'],
      ['git clone https://ada:ghp_abcdefghijklmnop1234@github.com/ada/repo.git', 'ghp_abcdefghijklmnop1234'],
      ['https://oauth2:glpat-abcdefghijklmnop1234@gitlab.example/r.git', 'glpat-abcdefghijklmnop1234'],
      ['token github_pat_11ABCDEFG0123456789_abcdef in the config', 'github_pat_11ABCDEFG0123456789_abcdef'],
      ['https://user:secretpass@example.test/path', 'secretpass'],
    ];
    for (const [text, secret] of samples) {
      const redacted = redactSecrets(text);
      expect(redacted, text).not.toContain(secret);
      expect(redacted, text).toContain(REDACTED);
    }
    expect(redactSecrets('Authorization: Bearer x1y2z3')).not.toMatch(/bearer\s/i);
  });

  it('leaves ordinary text and structure alone', () => {
    const text = '{"action":"ask","args":{"presentation":{"message":"Che cosa fa una join?"}},"tokens":{"input":12}}';
    expect(redactSecrets(text)).toBe(text);
    expect(redactSecrets('Il Tutor ha letto query.ts', ['abc'])).toBe('Il Tutor ha letto query.ts');
  });

  it('redacts secrets inside JSON that was serialized again (escaped quotes)', () => {
    const nested = JSON.stringify(JSON.stringify({ password: 's3cr3t-value', api_key: 'abc123def456' }));
    const redacted = redactSecrets(nested);
    expect(redacted).not.toContain('s3cr3t-value');
    expect(redacted).not.toContain('abc123def456');
    expect(redacted).toContain(REDACTED);
  });
});

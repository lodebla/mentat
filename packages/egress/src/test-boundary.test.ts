import { describe, expect, it } from 'vitest';
import { testEgressBoundary } from './test-boundary';

describe('testEgressBoundary', () => {
  it('substitutes DNS and dialing only in test mode', () => {
    const variables = { MENTAT_TEST_DNS_SERVER: '127.0.0.1:5353', MENTAT_TEST_EGRESS_ROUTES: JSON.stringify({ '93.184.216.34:443': '127.0.0.1:8443' }) };
    expect(testEgressBoundary(variables)).toEqual({});
    expect(testEgressBoundary({ ...variables, MENTAT_TEST_MODE: '0' })).toEqual({});
    const boundary = testEgressBoundary({ ...variables, MENTAT_TEST_MODE: '1' });
    expect(boundary.resolver).toBeTypeOf('function');
    expect(boundary.dialer).toBeTypeOf('function');
  });
});

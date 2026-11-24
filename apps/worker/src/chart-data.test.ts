import { describe, expect, it } from 'vitest';
import { ChartDataError, CHART_DATA_MAX_JSON_DEPTH, downloadChartData, parseCsv, parseJsonRecords, testEgressBoundary } from './chart-data';

const failure = async (run: Promise<unknown>): Promise<ChartDataError> => {
  const outcome = await run.then(() => undefined, (error: unknown) => error);
  if (!(outcome instanceof ChartDataError)) throw new Error(`Expected a ChartDataError, got ${String(outcome)}`);
  return outcome;
};

describe('chart data content', () => {
  it('reads CSV by its header, with quoted fields, numbers and empty cells', () => {
    expect(parseCsv('anno,valore,nota\r\n2024,4242,"a, b"\n2025,-1.5e2,\n\n')).toEqual([
      { anno: 2024, valore: 4242, nota: 'a, b' },
      { anno: 2025, valore: -150, nota: null },
    ]);
    expect(parseCsv('nome\n"=cmd|\' /C calc\'!A0"\n')).toEqual([{ nome: '=cmd|\' /C calc\'!A0' }]);
  });

  it('refuses CSV without a usable header or with ragged rows', () => {
    expect(() => parseCsv('anno,anno\n1,2\n')).toThrow(ChartDataError);
    expect(() => parseCsv('anno,valore\n2024\n')).toThrow(/row 2/);
    expect(() => parseCsv('anno\n"aperto\n')).toThrow(ChartDataError);
  });

  it('accepts a JSON array of records within the depth limit and refuses deeper or other shapes before parsing', () => {
    expect(parseJsonRecords('[{"anno":2024,"valore":{"min":1,"max":"[{"}}]')).toEqual([{ anno: 2024, valore: { min: 1, max: '[{' } }]);
    const deep = `[${'{"a":'.repeat(CHART_DATA_MAX_JSON_DEPTH)}1${'}'.repeat(CHART_DATA_MAX_JSON_DEPTH)}]`;
    expect(() => parseJsonRecords(deep)).toThrow(/deeper/);
    expect(() => parseJsonRecords('{"values":[]}')).toThrow(/array of records/);
    expect(() => parseJsonRecords('[1,2]')).toThrow(/array of records/);
  });
});

describe('instance policy and test boundary', () => {
  const unreachable = { resolver: async () => { throw new Error('the resolver must not be reached'); } };

  it('applies the instance switch and the allowed sites before any resolution', async () => {
    const source = { url: 'https://data.example.test/serie.csv', format: 'csv' } as const;
    expect(await failure(downloadChartData(source, { environment: { MENTAT_CHART_DATA_ENABLED: 'false' }, ...unreachable }))).toMatchObject({ failure: 'disabled' });
    expect(await failure(downloadChartData(source, { environment: { MENTAT_CHART_DATA_HOSTS: 'altro.example.test' }, ...unreachable }))).toMatchObject({ failure: 'site_not_allowed' });
  });

  it('keeps production rules: http, other ports, credentials and internal literals are refused without contacting anything', async () => {
    for (const url of ['http://data.example.test/a.csv', 'https://data.example.test:8443/a.csv', 'https://u:p@data.example.test/a.csv', 'https://0x7f000001/a.csv', 'https://[::ffff:10.0.0.1]/a.csv']) {
      expect(await failure(downloadChartData({ url, format: 'csv' }, { environment: {}, ...unreachable }))).toMatchObject({ failure: 'address_refused' });
    }
  });

  it('substitutes DNS and dialing only in test mode', () => {
    const variables = { MENTAT_TEST_DNS_SERVER: '127.0.0.1:5353', MENTAT_TEST_EGRESS_ROUTES: JSON.stringify({ '93.184.216.34:443': '127.0.0.1:8443' }) };
    expect(testEgressBoundary(variables)).toEqual({});
    expect(testEgressBoundary({ ...variables, MENTAT_TEST_MODE: '0' })).toEqual({});
    const boundary = testEgressBoundary({ ...variables, MENTAT_TEST_MODE: '1' });
    expect(boundary.resolver).toBeTypeOf('function');
    expect(boundary.dialer).toBeTypeOf('function');
  });
});

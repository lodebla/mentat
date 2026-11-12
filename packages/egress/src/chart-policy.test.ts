import { expect, it } from 'vitest';
import { approveUrl } from './egress';
import { chartDataPolicy } from './chart-policy';

it('restricts chart data sites without permitting internal addresses', async () => {
  const resolver = async () => ['93.184.216.34'];
  const hostPolicy = chartDataPolicy({ MENTAT_CHART_DATA_HOSTS: 'data.example.org' });
  await expect(approveUrl('https://data.example.org/data.csv', { hostPolicy, resolver })).resolves.toBeDefined();
  await expect(approveUrl('https://other.example.org/data.csv', { hostPolicy, resolver })).rejects.toMatchObject({ code: 'host_not_allowed' });
  await expect(approveUrl('https://data.example.org/data.csv', { hostPolicy, resolver: async () => ['127.0.0.1'] })).rejects.toMatchObject({ code: 'address_blocked' });
  await expect(approveUrl('https://data.example.org/data.csv', { hostPolicy: chartDataPolicy({ MENTAT_CHART_DATA_ENABLED: 'false' }), resolver })).rejects.toMatchObject({ code: 'host_not_allowed' });
});

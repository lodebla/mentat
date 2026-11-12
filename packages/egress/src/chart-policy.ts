import type { HostPolicy } from './egress';

/** Policy for every hop of chart data downloads; egress still enforces public HTTPS addresses. */
export function chartDataPolicy(environment: Record<string, string | undefined> = process.env): HostPolicy {
  const enabled = environment.MENTAT_CHART_DATA_ENABLED ?? 'true';
  if (enabled !== 'true' && enabled !== 'false') throw new Error('MENTAT_CHART_DATA_ENABLED must be true or false.');
  const configured = environment.MENTAT_CHART_DATA_HOSTS?.trim();
  const hosts = configured ? new Set(configured.split(',').map((entry) => {
    const host = entry.trim().toLowerCase();
    const url = new URL(`https://${host}`);
    if (!host || url.host !== host || url.pathname !== '/' || url.search || url.hash || url.username || url.password || url.port) {
      throw new Error('MENTAT_CHART_DATA_HOSTS must contain hostnames without ports or paths.');
    }
    return url.hostname;
  })) : null;
  return (url) => enabled === 'true' && (!hosts || hosts.has(url.hostname.toLowerCase()))
    ? { allow: true }
    : { allow: false, reason: 'Chart data from this site is disabled.' };
}

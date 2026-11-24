import type { HostPolicy } from './egress';

export const CHART_DATA_DISABLED = 'Chart data from the internet is disabled on this instance.';
export const CHART_DATA_SITE_NOT_ALLOWED = 'This site is not among the chart data sites allowed on this instance.';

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
  return (url) => enabled !== 'true' ? { allow: false, reason: CHART_DATA_DISABLED }
    : !hosts || hosts.has(url.hostname.toLowerCase()) ? { allow: true }
      : { allow: false, reason: CHART_DATA_SITE_NOT_ALLOWED };
}

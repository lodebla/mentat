import { connect as tlsConnect } from 'node:tls';
import { dnsResolver, type Dialer, type Resolver } from './egress';

/**
 * System boundary for API tests only: with MENTAT_TEST_MODE=1 the names are resolved by the DNS in
 * MENTAT_TEST_DNS_SERVER and a connection to an already verified `ip:443` listed in MENTAT_TEST_EGRESS_ROUTES
 * is carried to a local TLS origin. Address, port, TLS, redirect and size checks stay those of production.
 */
export function testEgressBoundary(environment: Record<string, string | undefined> = process.env): { resolver?: Resolver; dialer?: Dialer } {
  if (environment.MENTAT_TEST_MODE !== '1') return {};
  const server = environment.MENTAT_TEST_DNS_SERVER?.trim();
  const routes = environment.MENTAT_TEST_EGRESS_ROUTES ? JSON.parse(environment.MENTAT_TEST_EGRESS_ROUTES) as Record<string, string> : {};
  const dialer: Dialer = ({ address, port, servername }) => {
    const route = routes[`${address}:${port}`];
    const separator = route?.lastIndexOf(':') ?? -1;
    return route && separator > 0
      ? tlsConnect({ host: route.slice(0, separator), port: Number(route.slice(separator + 1)), servername, ALPNProtocols: ['http/1.1'] })
      : tlsConnect({ host: address, port, servername, ALPNProtocols: ['http/1.1'] });
  };
  return { ...(server ? { resolver: dnsResolver([server]) } : {}), ...(Object.keys(routes).length ? { dialer } : {}) };
}

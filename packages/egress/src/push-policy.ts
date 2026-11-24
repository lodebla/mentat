import { approveUrl, EgressError, type EgressOptions, type HostPolicy } from './egress';

/**
 * V08/FIXV08: the endpoint of a push subscription is chosen by a learner's browser. Beyond the egress rules (https, port 443, public
 * addresses only), the instance may restrict it to exact push service origins; an empty list leaves any public push service. A push
 * service never redirects: a redirect is refused, so the request and its authorization never reach another host.
 */
export function pushEndpointPolicy(endpointOrigins: readonly string[]): HostPolicy {
  return (url, { hop }) => {
    if (hop > 0) return { allow: false, reason: 'Push services do not redirect.' };
    if (endpointOrigins.length > 0 && !endpointOrigins.includes(url.origin)) return { allow: false, reason: 'Not a push service this instance delivers to.' };
    return { allow: true };
  };
}

/** True when the endpoint passes the same checks a delivery to it will: the registration refuses what the worker would never call. */
export async function approvePushEndpoint(
  endpoint: string,
  endpointOrigins: readonly string[],
  options: Omit<EgressOptions, 'hostPolicy'> = {},
): Promise<boolean> {
  try {
    await approveUrl(endpoint, { ...options, hostPolicy: pushEndpointPolicy(endpointOrigins) });
    return true;
  } catch (error) {
    if (error instanceof EgressError) return false;
    throw error;
  }
}

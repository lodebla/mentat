/** V08: the instance's Web Push service (VAPID), optional like SMTP. Read the same way by the web server and the worker. */
export interface PushConfiguration {
  readonly publicKey: string;
  readonly privateKey: string;
  /** `mailto:` or `https:` contact of the operator, sent to the push services. */
  readonly subject: string;
  /** Push service origins the worker may deliver to; empty means any `https:` endpoint. */
  readonly endpointOrigins: readonly string[];
}

export function pushConfiguration(environment: NodeJS.ProcessEnv = process.env): PushConfiguration | null {
  const publicKey = environment.MENTAT_PUSH_VAPID_PUBLIC_KEY?.trim();
  const privateKey = environment.MENTAT_PUSH_VAPID_PRIVATE_KEY?.trim();
  const subject = environment.MENTAT_PUSH_SUBJECT?.trim();
  if (!publicKey || !privateKey || !subject) return null;
  const endpointOrigins = (environment.MENTAT_PUSH_ENDPOINT_ORIGINS ?? '').split(',').map((origin) => origin.trim()).filter(Boolean);
  return { publicKey, privateKey, subject, endpointOrigins };
}

/** A subscription endpoint the worker may call: an allowed push service origin, or any `https:` one when none is listed. */
export function isAllowedPushEndpoint(endpoint: string, configuration: PushConfiguration): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  return configuration.endpointOrigins.length > 0 ? configuration.endpointOrigins.includes(url.origin) : url.protocol === 'https:';
}

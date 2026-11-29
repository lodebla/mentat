import { createECDH } from 'node:crypto';

/** V08: the instance's Web Push service (VAPID), optional like SMTP. Read the same way by the web server and the worker. */
export interface PushConfiguration {
  readonly publicKey: string;
  readonly privateKey: string;
  /** `mailto:` or `https:` contact of the operator, sent to the push services. */
  readonly subject: string;
  /**
   * Push service origins the worker may deliver to; empty means any. Either way every endpoint passes the egress checks of
   * `@mentat/egress` (https, port 443, public addresses only) at registration and before every delivery.
   */
  readonly endpointOrigins: readonly string[];
}

/** Why push is off: not configured at all, or configured with keys or a contact the push services would refuse. */
export type PushConfigurationProblem = 'not_configured' | 'invalid_keys' | 'invalid_subject';

type Variables = Readonly<Record<string, string | undefined>>;

function readVariables(environment: Variables) {
  return {
    publicKey: environment.MENTAT_PUSH_VAPID_PUBLIC_KEY?.trim() ?? '',
    privateKey: environment.MENTAT_PUSH_VAPID_PRIVATE_KEY?.trim() ?? '',
    subject: environment.MENTAT_PUSH_SUBJECT?.trim() ?? '',
  };
}

/** A P-256 pair in base64url whose private key (32 bytes) generates the uncompressed public key (65 bytes). */
function validKeyPair(publicKey: string, privateKey: string): boolean {
  const base64url = /^[A-Za-z0-9_-]+$/;
  if (!base64url.test(publicKey) || !base64url.test(privateKey)) return false;
  const publicBytes = Buffer.from(publicKey, 'base64url');
  const privateBytes = Buffer.from(privateKey, 'base64url');
  if (publicBytes.length !== 65 || publicBytes[0] !== 4 || privateBytes.length !== 32) return false;
  try {
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(privateBytes);
    return ecdh.getPublicKey().equals(publicBytes);
  } catch {
    return false;
  }
}

export function pushConfigurationProblem(environment: Variables = process.env): PushConfigurationProblem | null {
  const { publicKey, privateKey, subject } = readVariables(environment);
  if (!publicKey || !privateKey || !subject) return 'not_configured';
  if (!validKeyPair(publicKey, privateKey)) return 'invalid_keys';
  if (!/^(mailto:\S+|https:\/\/\S+)$/.test(subject)) return 'invalid_subject';
  return null;
}

/** The push service of the instance, or null when it is not configured or not usable (see `pushConfigurationProblem`). */
export function pushConfiguration(environment: Variables = process.env): PushConfiguration | null {
  if (pushConfigurationProblem(environment) !== null) return null;
  const { publicKey, privateKey, subject } = readVariables(environment);
  const endpointOrigins = (environment.MENTAT_PUSH_ENDPOINT_ORIGINS ?? '').split(',').map((origin) => origin.trim()).filter(Boolean);
  return { publicKey, privateKey, subject, endpointOrigins };
}

import { isIP } from 'node:net';

export type AddressVerdict =
  | { readonly allowed: true; readonly address: string; readonly family: 4 | 6 }
  | { readonly allowed: false; readonly address: string; readonly reason: string };

type Bytes = readonly number[];

function parseIpv4(address: string): Bytes | undefined {
  const parts = address.split('.');
  if (parts.length !== 4) return undefined;
  const bytes = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN));
  return bytes.every((byte) => byte >= 0 && byte <= 255) ? bytes : undefined;
}

function parseIpv6(address: string): Bytes | undefined {
  let text = address.split('%', 1)[0] ?? '';
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4(tail);
    if (!v4) return undefined;
    const high = ((v4[0] ?? 0) << 8) | (v4[1] ?? 0);
    const low = ((v4[2] ?? 0) << 8) | (v4[3] ?? 0);
    text = `${text.slice(0, lastColon + 1)}${high.toString(16)}:${low.toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const groups = (part: string) => (part === '' ? [] : part.split(':'));
  const head = groups(halves[0] ?? '');
  const rest = halves.length === 2 ? groups(halves[1] ?? '') : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return undefined;
  const all = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...rest];
  const bytes: number[] = [];
  for (const group of all) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return undefined;
    const value = Number.parseInt(group, 16);
    bytes.push(value >> 8, value & 0xff);
  }
  return bytes;
}

function inPrefix(bytes: Bytes, prefix: Bytes, bits: number): boolean {
  for (let bit = 0; bit < bits; bit += 8) {
    const width = Math.min(8, bits - bit);
    const mask = (0xff << (8 - width)) & 0xff;
    if (((bytes[bit >> 3] ?? 0) & mask) !== ((prefix[bit >> 3] ?? 0) & mask)) return false;
  }
  return true;
}

function v4Range(cidr: string, reason: string) {
  const [address = '', bits = '32'] = cidr.split('/');
  const prefix = parseIpv4(address);
  if (!prefix) throw new Error(`Invalid IPv4 range ${cidr}`);
  return { prefix, bits: Number(bits), reason };
}

function v6Range(cidr: string, reason: string) {
  const [address = '', bits = '128'] = cidr.split('/');
  const prefix = parseIpv6(address);
  if (!prefix) throw new Error(`Invalid IPv6 range ${cidr}`);
  return { prefix, bits: Number(bits), reason };
}

/** IANA IPv4 Special-Purpose Address Registry, plus multicast and reserved space. */
const BLOCKED_V4 = [
  v4Range('0.0.0.0/8', 'this-network'),
  v4Range('10.0.0.0/8', 'private'),
  v4Range('100.64.0.0/10', 'cgnat'),
  v4Range('127.0.0.0/8', 'loopback'),
  v4Range('169.254.0.0/16', 'link-local'),
  v4Range('172.16.0.0/12', 'private'),
  v4Range('192.0.0.0/24', 'ietf-protocol-assignments'),
  v4Range('192.0.2.0/24', 'documentation'),
  v4Range('192.31.196.0/24', 'as112'),
  v4Range('192.52.193.0/24', 'amt'),
  v4Range('192.88.99.0/24', '6to4-relay'),
  v4Range('192.168.0.0/16', 'private'),
  v4Range('192.175.48.0/24', 'as112'),
  v4Range('198.18.0.0/15', 'benchmarking'),
  v4Range('198.51.100.0/24', 'documentation'),
  v4Range('203.0.113.0/24', 'documentation'),
  v4Range('224.0.0.0/4', 'multicast'),
  v4Range('240.0.0.0/4', 'reserved'),
];

const GLOBAL_UNICAST_V6 = v6Range('2000::/3', 'global');
const MAPPED_V6 = v6Range('::ffff:0:0/96', 'ipv4-mapped');
const NAT64_V6 = v6Range('64:ff9b::/96', 'nat64');
const SIX_TO_FOUR_V6 = v6Range('2002::/16', '6to4');

/** Special-purpose blocks inside 2000::/3 (IANA IPv6 Special-Purpose Address Registry). */
const BLOCKED_GLOBAL_V6 = [
  v6Range('2001::/23', 'ietf-protocol-assignments'),
  v6Range('2001:db8::/32', 'documentation'),
  v6Range('3fff::/20', 'documentation'),
];

function classifyV4(bytes: Bytes): string | undefined {
  return BLOCKED_V4.find((range) => inPrefix(bytes, range.prefix, range.bits))?.reason;
}

function formatV6(bytes: Bytes): string {
  const groups: string[] = [];
  for (let index = 0; index < 16; index += 2) {
    groups.push((((bytes[index] ?? 0) << 8) | (bytes[index + 1] ?? 0)).toString(16));
  }
  return groups.join(':');
}

/**
 * Decides whether one resolved address may be contacted. Only globally routable
 * unicast addresses pass; IPv4 addresses embedded in IPv4-mapped, NAT64 and 6to4
 * IPv6 addresses are checked as IPv4 addresses.
 */
export function classifyAddress(address: string): AddressVerdict {
  const family = isIP(address.split('%', 1)[0] ?? '');
  if (family === 4) {
    const bytes = parseIpv4(address);
    if (!bytes) return { allowed: false, address, reason: 'invalid' };
    const reason = classifyV4(bytes);
    return reason ? { allowed: false, address, reason } : { allowed: true, address: bytes.join('.'), family: 4 };
  }
  if (family !== 6) return { allowed: false, address, reason: 'invalid' };
  const bytes = parseIpv6(address);
  if (!bytes) return { allowed: false, address, reason: 'invalid' };
  if (address.includes('%')) return { allowed: false, address, reason: 'scoped' };

  if (inPrefix(bytes, MAPPED_V6.prefix, MAPPED_V6.bits)) {
    const embedded = bytes.slice(12, 16);
    const reason = classifyV4(embedded);
    return reason
      ? { allowed: false, address, reason: `ipv4-mapped:${reason}` }
      : { allowed: true, address: embedded.join('.'), family: 4 };
  }
  if (inPrefix(bytes, NAT64_V6.prefix, NAT64_V6.bits)) {
    const reason = classifyV4(bytes.slice(12, 16));
    return reason ? { allowed: false, address, reason: `nat64:${reason}` } : { allowed: true, address: formatV6(bytes), family: 6 };
  }
  if (!inPrefix(bytes, GLOBAL_UNICAST_V6.prefix, GLOBAL_UNICAST_V6.bits)) {
    return { allowed: false, address, reason: 'not-global-unicast' };
  }
  if (inPrefix(bytes, SIX_TO_FOUR_V6.prefix, SIX_TO_FOUR_V6.bits)) {
    const reason = classifyV4(bytes.slice(2, 6));
    return reason ? { allowed: false, address, reason: `6to4:${reason}` } : { allowed: true, address: formatV6(bytes), family: 6 };
  }
  const special = BLOCKED_GLOBAL_V6.find((range) => inPrefix(bytes, range.prefix, range.bits));
  return special ? { allowed: false, address, reason: special.reason } : { allowed: true, address: formatV6(bytes), family: 6 };
}

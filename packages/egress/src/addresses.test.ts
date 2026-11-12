import { describe, expect, it } from 'vitest';
import { classifyAddress } from './addresses';

describe('classifyAddress', () => {
  it.each([
    ['93.184.216.34', '93.184.216.34'],
    ['8.8.8.8', '8.8.8.8'],
    ['2606:4700:4700::1111', '2606:4700:4700:0:0:0:0:1111'],
    // Embedded public IPv4 stays contactable.
    ['::ffff:8.8.8.8', '8.8.8.8'],
    ['64:ff9b::808:808', '64:ff9b:0:0:0:0:808:808'],
    ['2002:0808:0808::1', '2002:808:808:0:0:0:0:1'],
  ])('allows the public address %s', (address, normalised) => {
    expect(classifyAddress(address)).toMatchObject({ allowed: true, address: normalised });
  });

  it.each([
    ['0.0.0.0', 'this-network'],
    ['10.1.2.3', 'private'],
    ['100.64.0.1', 'cgnat'],
    ['100.127.255.255', 'cgnat'],
    ['127.0.0.1', 'loopback'],
    ['127.255.255.254', 'loopback'],
    ['169.254.169.254', 'link-local'],
    ['172.16.0.1', 'private'],
    ['172.31.255.255', 'private'],
    ['192.0.0.8', 'ietf-protocol-assignments'],
    ['192.0.2.1', 'documentation'],
    ['192.88.99.1', '6to4-relay'],
    ['192.168.1.1', 'private'],
    ['198.18.0.1', 'benchmarking'],
    ['198.19.255.255', 'benchmarking'],
    ['198.51.100.7', 'documentation'],
    ['203.0.113.7', 'documentation'],
    ['224.0.0.1', 'multicast'],
    ['239.255.255.255', 'multicast'],
    ['240.0.0.1', 'reserved'],
    ['255.255.255.255', 'reserved'],
    ['::', 'not-global-unicast'],
    ['::1', 'not-global-unicast'],
    ['fc00::1', 'not-global-unicast'],
    ['fd12:3456:789a::1', 'not-global-unicast'],
    ['fe80::1', 'not-global-unicast'],
    ['ff02::1', 'not-global-unicast'],
    ['100::1', 'not-global-unicast'],
    ['64:ff9b:1::a00:1', 'not-global-unicast'],
    ['2001:db8::1', 'documentation'],
    ['2001::1', 'ietf-protocol-assignments'],
    ['3fff::1', 'documentation'],
    // IPv4 hidden inside IPv6.
    ['::ffff:127.0.0.1', 'ipv4-mapped:loopback'],
    ['::ffff:a00:1', 'ipv4-mapped:private'],
    ['::ffff:169.254.169.254', 'ipv4-mapped:link-local'],
    ['64:ff9b::7f00:1', 'nat64:loopback'],
    ['64:ff9b::10.0.0.1', 'nat64:private'],
    ['2002:7f00:0001::1', '6to4:loopback'],
    ['2002:c0a8:0101::1', '6to4:private'],
    ['2002:a9fe:a9fe::', '6to4:link-local'],
    ['not-an-address', 'invalid'],
  ])('blocks %s as %s', (address, reason) => {
    expect(classifyAddress(address)).toEqual({ allowed: false, address, reason });
  });

  it('blocks the boundaries of private ranges but not their public neighbours', () => {
    expect(classifyAddress('172.15.255.255').allowed).toBe(true);
    expect(classifyAddress('172.32.0.0').allowed).toBe(true);
    expect(classifyAddress('100.63.255.255').allowed).toBe(true);
    expect(classifyAddress('100.128.0.0').allowed).toBe(true);
    expect(classifyAddress('198.20.0.0').allowed).toBe(true);
  });
});

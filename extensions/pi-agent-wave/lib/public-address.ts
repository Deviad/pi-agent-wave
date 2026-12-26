import { BlockList, isIP, SocketAddress } from 'node:net';

const special = new BlockList();
for (const [network, bits] of [
	['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
	['168.63.129.16', 32], ['169.254.0.0', 16], ['172.16.0.0', 12],
	['192.0.0.0', 24], ['192.0.2.0', 24], ['192.31.196.0', 24], ['192.52.193.0', 24],
	['192.88.99.0', 24], ['192.168.0.0', 16], ['192.175.48.0', 24],
	['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) special.addSubnet(network, bits);

// Only global unicast 2000::/3, excluding protocol assignments, documentation,
// transition mechanisms and special-purpose anycast prefixes.
special.addSubnet('2001::', 23, 'ipv6');
special.addSubnet('2001:db8::', 32, 'ipv6');
special.addSubnet('2002::', 16, 'ipv6');
special.addSubnet('2620:4f:8000::', 48, 'ipv6');
special.addSubnet('3fff::', 20, 'ipv6');

export function publicAddress(address: string): boolean {
	const family = isIP(address);
	if (family === 4) return !special.check(address);
	if (family !== 6 || !/^[23][a-f0-9]{3}:[a-f0-9:]+$/.test(address)) return false;
	return new SocketAddress({ address, family: 'ipv6' }).address === address && !special.check(address, 'ipv6');
}

import { isIPv4, isIPv6 } from 'node:net';

const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

export type AllowedValue = { kind: 'network' | 'domain'; value: string; everyone: boolean };

const toNumber = (ip: string): number => ip.split('.').reduce((sum, part) => sum * 256 + Number(part), 0);
const toText = (n: number): string => [24, 16, 8, 0].map((shift) => Math.floor(n / 2 ** shift) % 256).join('.');

/** Accepts an IPv4 address, an IPv4 network or a domain. Returns a message when it is none of them. */
export function parseAllowed(input: string): AllowedValue | { problem: string } {
  const text = input.trim().toLowerCase().replace(/\.$/, '');
  const [address = '', bitsText, ...rest] = text.split('/');
  if (isIPv4(address) && rest.length === 0) {
    const bits = bitsText === undefined ? 32 : /^\d{1,2}$/.test(bitsText) ? Number(bitsText) : 33;
    if (bits > 32) return { problem: 'The part after "/" must be a number from 0 to 32' };
    const size = 2 ** (32 - bits);
    const start = Math.floor(toNumber(address) / size) * size;
    if (start !== toNumber(address)) {
      return { problem: `Did you mean ${toText(start)}/${bits} for the whole network, or ${address}/32 for one address?` };
    }
    // Several huge networks together are everyone too, so the warning starts early.
    return { kind: 'network', value: `${address}/${bits}`, everyone: bits < 8 };
  }
  if (text.includes(':')) return { problem: 'Only IPv4 addresses are supported' };
  if (DOMAIN.test(text)) return { kind: 'domain', value: text, everyone: false };
  return { problem: 'Enter an IPv4 address, a network such as 10.0.0.0/24, or a domain' };
}

/** The address that the server sees this controller come from, as a network, and the SSH port of the server. */
export function parseSshConnection(text: string): { controller: string; port: number } {
  const [from = '', , , port = ''] = text.trim().split(' ');
  const address = from.replace(/^::ffff:(?=\d+\.)/, '').replace(/%.*$/, '');
  const bits = isIPv4(address) ? 32 : isIPv6(address) ? 128 : 0;
  if (bits === 0 || !/^\d{1,5}$/.test(port)) {
    throw new Error('Could not read which address the server sees for this controller');
  }
  return { controller: `${address}/${bits}`, port: Number(port) };
}

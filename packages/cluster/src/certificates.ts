import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { isIPv4 } from 'node:net';

/** A small writer for exactly two kinds of X.509 certificate: our private CA and a MongoDB member. */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CA_DAYS = 3650;
const MEMBER_DAYS = 365;

export interface KeyPair {
  certificate: string;
  privateKey: string;
}
export interface MemberCertificate extends KeyPair {
  expiresAt: number;
}
export interface MemberNames {
  clusterId: string;
  ips: readonly string[];
  hostname: string | null;
}

const tlv = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  if (body.length < 0x80) return Buffer.concat([Buffer.from([tag, body.length]), body]);
  const hex = body.length.toString(16);
  const size = Buffer.from(hex.padStart(hex.length + (hex.length % 2), '0'), 'hex');
  return Buffer.concat([Buffer.from([tag, 0x80 | size.length]), size, body]);
};
const sequence = (...parts: Buffer[]) => tlv(0x30, ...parts);
const octets = (body: Buffer) => tlv(0x04, body);
const bits = (body: Buffer, unused = 0) => tlv(0x03, Buffer.from([unused]), body);
const TRUE = tlv(0x01, Buffer.from([0xff]));

function oid(text: string): Buffer {
  const [first = 0, second = 0, ...rest] = text.split('.').map(Number);
  const bytes = [first * 40 + second];
  for (const part of rest) {
    const groups = [part & 0x7f];
    for (let n = part >>> 7; n > 0; n >>>= 7) groups.unshift((n & 0x7f) | 0x80);
    bytes.push(...groups);
  }
  return tlv(0x06, Buffer.from(bytes));
}

function time(ms: number): Buffer {
  const text = `${new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 14)}Z`;
  // X.509 uses two-digit years before 2050.
  return Number(text.slice(0, 4)) < 2050
    ? tlv(0x17, Buffer.from(text.slice(2)))
    : tlv(0x18, Buffer.from(text));
}

const NAME_PARTS = { O: '2.5.4.10', OU: '2.5.4.11', CN: '2.5.4.3' };
const name = (parts: [keyof typeof NAME_PARTS, string][]): Buffer =>
  sequence(...parts.map(([key, value]) =>
    tlv(0x31, sequence(oid(NAME_PARTS[key]), tlv(0x0c, Buffer.from(value, 'utf8'))))));

const extension = (id: string, critical: boolean, value: Buffer): Buffer =>
  sequence(oid(id), ...(critical ? [TRUE] : []), octets(value));
/** The CA is named without OU, so that MongoDB never mistakes it for a member. */
const authorityName = (clusterId: string) => name([['O', 'dbpilot CA'], ['CN', `dbpilot ${clusterId}`]]);

const publicKeyOf = (privateKey: string): Buffer =>
  createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
const keyId = (publicKey: Buffer): Buffer => createHash('sha256').update(publicKey).digest().subarray(0, 20);
const newPrivateKey = (): string =>
  generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;

function certificate(input: {
  issuer: Buffer; subject: Buffer; from: number; to: number;
  publicKey: Buffer; signer: string; extensions: Buffer[];
}): string {
  const algorithm = sequence(oid('1.2.840.10045.4.3.2')); // ECDSA with SHA-256
  const serial = randomBytes(16);
  // Positive, and never with a leading zero byte.
  serial[0] = ((serial[0] ?? 0) & 0x7f) | 0x40;
  const body = sequence(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))), // version 3
    tlv(0x02, serial),
    algorithm,
    input.issuer,
    sequence(time(input.from), time(input.to)),
    input.subject,
    input.publicKey,
    tlv(0xa3, sequence(...input.extensions)),
  );
  const der = sequence(body, algorithm, bits(sign('sha256', body, createPrivateKey(input.signer))));
  const lines = der.toString('base64').match(/.{1,64}/g) ?? [];
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`;
}

/** Its key stays on the controller, encrypted. */
export function createAuthority(clusterId: string, now: number): KeyPair & { clusterId: string } {
  const privateKey = newPrivateKey();
  const publicKey = publicKeyOf(privateKey);
  const subject = authorityName(clusterId);
  return {
    clusterId,
    privateKey,
    certificate: certificate({
      issuer: subject, subject, from: now - HOUR, to: now + CA_DAYS * DAY, publicKey, signer: privateKey,
      extensions: [
        extension('2.5.29.19', true, sequence(TRUE)),
        extension('2.5.29.15', true, bits(Buffer.from([0x06]), 1)), // sign certificates and CRLs
        extension('2.5.29.14', false, octets(keyId(publicKey))),
        extension('2.5.29.35', false, sequence(tlv(0x80, keyId(publicKey)))),
      ],
    }),
  };
}

export function issueMemberCertificate(
  ca: KeyPair & { clusterId: string },
  { clusterId, ips, hostname }: MemberNames,
  now: number,
): MemberCertificate {
  const privateKey = newPrivateKey();
  const publicKey = publicKeyOf(privateKey);
  const expiresAt = Math.floor((now + MEMBER_DAYS * DAY) / 1000) * 1000;
  const addresses = ips.map((ip) => {
    if (!isIPv4(ip)) throw new Error(`${ip} is not an IPv4 address`);
    return tlv(0x87, Buffer.from(ip.split('.').map(Number)));
  });
  const names = hostname === null ? [] : [tlv(0x82, Buffer.from(hostname, 'ascii'))];
  return {
    privateKey,
    expiresAt,
    certificate: certificate({
      issuer: authorityName(ca.clusterId),
      subject: name([['O', 'dbpilot'], ['OU', clusterId], ['CN', hostname ?? ips.at(-1) ?? 'member']]),
      from: now - HOUR, to: expiresAt, publicKey, signer: ca.privateKey,
      extensions: [
        extension('2.5.29.19', true, sequence()),
        extension('2.5.29.15', true, bits(Buffer.from([0x80]), 7)), // digital signature
        extension('2.5.29.37', false, sequence(oid('1.3.6.1.5.5.7.3.1'), oid('1.3.6.1.5.5.7.3.2'))),
        extension('2.5.29.17', false, sequence(...names, ...addresses)),
        extension('2.5.29.14', false, octets(keyId(publicKey))),
        extension('2.5.29.35', false, sequence(tlv(0x80, keyId(publicKeyOf(ca.privateKey))))),
      ],
    }),
  };
}

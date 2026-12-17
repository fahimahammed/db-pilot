import { createServer } from 'node:tls';
import { ConnectionLostError } from '@dbpilot/core';
import { BSON } from 'mongodb';
import { describe, expect, test } from 'vitest';
import { parseAllowed, parseSshConnection } from '../addresses.ts';
import { createAuthority, issueMemberCertificate } from '../certificates.ts';
import { Cloudflare, recordsFor } from '../dns.ts';
import { parseHost } from '../metrics.ts';
import { connectMongo } from '../mongo.ts';
import { HOST_SAMPLE } from '../testing.ts';

describe('allowed addresses', () => {
  test.each([
    ['10.0.0.5', '10.0.0.5/32'], [' 10.0.0.0/24 ', '10.0.0.0/24'], ['App.Example.com.', 'app.example.com'],
    ['0.0.0.0/0', '0.0.0.0/0'],
  ])('%s', (input, value) => expect(parseAllowed(input)).toMatchObject({ value }));

  test.each([
    ['10.0.0.5/24', /10\.0\.0\.0\/24/], ['10.0.0.5/33', /0 to 32/], ['10.0.0.5/', /0 to 32/], ['10.0.0', /Enter an IPv4/],
    ['2001:db8::1', /Only IPv4/], ['', /Enter/], ['localhost', /Enter/], ['a b.com', /Enter/], ['10.0.0.256', /Enter/],
    ['10.0.0.0/24/1', /Enter/], ['1.2.3.4; drop', /Enter/],
  ])('refuses %s', (input, problem) => expect(parseAllowed(input)).toEqual({ problem: expect.stringMatching(problem) }));

  test('knows when nearly everyone is allowed', () => {
    const everyone = (text: string) => (parseAllowed(text) as { everyone: boolean }).everyone;
    expect(['0.0.0.0/0', '128.0.0.0/1', '0.0.0.0/7'].map(everyone)).toEqual([true, true, true]);
    expect(['10.0.0.0/8', '10.0.0.1'].map(everyone)).toEqual([false, false]);
  });

  test('reads the address of the controller', () => {
    expect(parseSshConnection('10.0.0.1 5000 10.0.0.5 2222\n')).toEqual({ controller: '10.0.0.1/32', port: 2222 });
    expect(parseSshConnection('::ffff:10.0.0.1 5000 ::ffff:10.0.0.5 22').controller).toBe('10.0.0.1/32');
    expect(parseSshConnection('2001:db8::1 5000 2001:db8::2 22').controller).toBe('2001:db8::1/128');
    expect(() => parseSshConnection('')).toThrow(/Could not read/);
  });
});

describe('host values', () => {
  test('reads the file systems and counters of the right device', () => {
    expect(parseHost(HOST_SAMPLE)).toEqual({
      cpuTotal: 1000, cpuBusy: 200, memoryUsedPercent: 25, diskUsedPercent: 25, diskFreeBytes: 750_000,
      netIn: 1000, netOut: 2000, diskRead: 50 * 512, diskWrite: 100 * 512,
    });
  });
  test('missing values are null, not zero', () => {
    expect(Object.values(parseHost('nothing useful')).every((v) => v === null)).toBe(true);
  });
});

describe('Cloudflare', () => {
  const ZONE = 'a'.repeat(32);
  const reply = (status: number, body: unknown) => async () => Response.json(body, { status });
  test('explains a refusal without the token', async () => {
    const api = new Cloudflare('secret-token', reply(403, { success: false, errors: [{ message: 'Invalid access token' }] }) as typeof fetch);
    await expect(api.findZone('example.com')).rejects.toThrow('Cloudflare refused: Invalid access token');
  });
  test('an outage is not a refusal', async () => {
    const api = new Cloudflare('t', reply(503, {}) as typeof fetch);
    await expect(api.findZone('example.com')).rejects.toThrow(ConnectionLostError);
  });
  test('the records of the database become exactly the wanted ones', async () => {
    let records: Record<string, unknown>[] = [{ id: 'other', type: 'A', name: 'www.example.com', content: '9.9.9.9', comment: null }];
    const calls: string[] = [];
    let next = 0;
    const api = new Cloudflare('t', (async (url: string, init: RequestInit) => {
      const id = new URL(url).pathname.split('/')[6];
      const body = init.body ? JSON.parse(String(init.body)) as object : {};
      if (init.method !== 'GET') calls.push(String(init.method));
      if (init.method === 'POST') records.push({ ...body, id: `r${next++}` });
      if (init.method === 'PUT') records = records.map((r) => (r['id'] === id ? { ...body, id } : r));
      if (init.method === 'DELETE') records = records.filter((r) => r['id'] !== id);
      return Response.json({ success: true, result: init.method === 'GET' ? records : {} });
    }) as typeof fetch);
    const member = (number: number, isListed = true) => ({ number, publicAddress: `1.1.1.${number}`, isListed });
    const names = (type: string) => records.filter((r) => r['type'] === type).map((r) => (r['data'] as { target: string } | undefined)?.target ?? r['name']);
    const three = recordsFor('shop', 'example.com', [member(1), member(2), member(3, false)], '1.1.1.1');
    expect(await api.isPublished(ZONE, three, 'mark')).toBe(false);
    await api.publish(ZONE, three, 'mark');
    expect(await api.isPublished(ZONE, three, 'mark')).toBe(true);
    expect(names('SRV')).toEqual(['n1.shop.db.example.com', 'n2.shop.db.example.com']);
    const replaced = recordsFor('shop', 'example.com', [member(1), member(3), member(4)], '1.1.1.3');
    await api.publish(ZONE, replaced, 'mark');
    expect(await api.isPublished(ZONE, replaced, 'mark')).toBe(true);
    expect(names('A')).not.toContain('n2.shop.db.example.com');
    expect(names('A')).toContain('www.example.com');
    calls.length = 0;
    await api.publish(ZONE, replaced, 'mark');
    await api.pointTo(ZONE, 'primary.shop.db.example.com', '1.1.1.3', 'mark');
    expect(calls).toEqual([]);
    await api.pointTo(ZONE, 'primary.shop.db.example.com', '1.1.1.4', 'mark');
    expect(records.find((r) => r['name'] === 'primary.shop.db.example.com')).toMatchObject({ content: '1.1.1.4', proxied: false });
    await api.pointTo(ZONE, 'www.example.com', '1.1.1.4', 'mark');
    expect(calls).toEqual(['PUT']);
  });
  test('reads every page before it says that a name is free', async () => {
    const wanted = recordsFor('shop', 'example.com', [{ number: 1, publicAddress: '1.2.3.4', isListed: true }], '1.2.3.4');
    const pages: string[] = [];
    const api = new Cloudflare('t', (async (url: string) => {
      const page = new URL(url).searchParams.get('page') ?? '';
      pages.push(page);
      const result = page === '2' ? [{ id: 'x', type: 'A', name: 'n1.shop.db.example.com', content: '9.9.9.9' }] : [];
      return Response.json({ success: true, result, result_info: { total_pages: 2 } });
    }) as typeof fetch);
    await expect(api.publish(ZONE, wanted, 'mark')).rejects.toThrow(/did not create/);
    expect(pages).toEqual(['1', '2']);
  });
});

/** Speaks just enough of MongoDB's protocol to test our connection: TLS, our CA, and commands as objects. */
async function listen() {
  const ca = createAuthority('c', Date.now());
  const pair = issueMemberCertificate(ca, { clusterId: 'c', ips: ['127.0.0.1', '10.0.0.5'], hostname: null }, Date.now());
  const seen: Record<string, unknown>[] = [];
  const server = createServer({ cert: pair.certificate, key: pair.privateKey }, (socket) => {
    let data = Buffer.alloc(0);
    socket.on('error', () => {});
    socket.on('data', (chunk: Buffer) => {
      data = Buffer.concat([data, chunk]);
      while (data.length >= 4 && data.length >= data.readInt32LE(0)) {
        const message = data.subarray(0, data.readInt32LE(0));
        data = data.subarray(message.length);
        const old = message.readInt32LE(12) === 2004;
        const start = old ? message.indexOf(0, 20) + 9 : 21;
        const command = BSON.deserialize(message.subarray(start, start + message.readInt32LE(start)));
        seen.push(command);
        const hello = {
          ok: 1, isWritablePrimary: true, ismaster: true, helloOk: true, minWireVersion: 0, maxWireVersion: 25, setName: 'shop',
          hosts: ['10.0.0.5:27017'], me: '10.0.0.5:27017', maxBsonObjectSize: 16777216, maxMessageSizeBytes: 48000000,
          maxWriteBatchSize: 100000, localTime: new Date(), connectionId: 1,
        };
        const answer = 'boom' in command ? { ok: 0, code: 13, codeName: 'Unauthorized', errmsg: 'no' } : hello;
        const body = Buffer.from(BSON.serialize(answer));
        const prefix = old ? Buffer.alloc(20) : Buffer.alloc(5);
        if (old) prefix.writeInt32LE(1, 16);
        const header = Buffer.alloc(16);
        header.writeInt32LE(16 + prefix.length + body.length, 0);
        header.writeInt32LE(message.readInt32LE(4), 8);
        header.writeInt32LE(old ? 1 : 2013, 12);
        socket.write(Buffer.concat([header, prefix, body]));
      }
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return { ca, pair, seen, port: (server.address() as { port: number }).port, close: () => server.close() };
}

describe('MongoDB connection', { timeout: 40_000 }, () => {
  test('uses TLS with our CA and stays on the tunnel', async () => {
    const server = await listen();
    const mongo = await connectMongo({ port: server.port, ca: server.ca.certificate, login: null });
    // The server names itself 10.0.0.5, which the controller cannot reach.
    expect(await mongo.command('admin', { hello: 1 })).toMatchObject({ setName: 'shop' });
    expect((await mongo.shownCertificate()).replace(/\s/g, '')).toBe(server.pair.certificate.replace(/\s/g, ''));
    await expect(mongo.command('admin', { boom: 1 })).rejects.toMatchObject({ codeName: 'Unauthorized' });
    await mongo.close();
    server.close();
  });

  test('refuses a server with another CA', async () => {
    const server = await listen();
    const other = createAuthority('c', Date.now()).certificate;
    await expect(connectMongo({ port: server.port, ca: other, login: null })).rejects.toThrow(ConnectionLostError);
    expect(server.seen).toEqual([]);
    server.close();
  });
});

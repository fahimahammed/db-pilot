import { describe, expect, test } from 'vitest';
import { checkEndpoint, S3Bucket, signedHeaders, testAccess } from '../s3.ts';
import { FakeBucket } from '../testing.ts';

const CREDENTIALS = { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' };
const bucketOn = (storage: FakeBucket) =>
  new S3Bucket({ endpoint: 'https://s3.test', region: 'auto', bucket: 'b1', ...CREDENTIALS }, storage.fetch);

/** https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html, "GET Object" and "List Objects". */
describe('signature', () => {
  const at = Date.parse('2013-05-24T00:00:00Z');
  const host = 'examplebucket.s3.amazonaws.com';
  test('is the one from Amazon for reading an object', () => {
    const { authorization } = signedHeaders({
      method: 'GET', url: new URL(`https://${host}/test.txt`), headers: { range: 'bytes=0-9' }, body: Buffer.alloc(0),
      region: 'us-east-1', ...CREDENTIALS, now: at,
    });
    expect(authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, ' +
      'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, ' +
      'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
  });
  test('is the one from Amazon for a listing', () => {
    const { authorization } = signedHeaders({
      method: 'GET', url: new URL(`https://${host}/?max-keys=2&prefix=J`), headers: {}, body: Buffer.alloc(0),
      region: 'us-east-1', ...CREDENTIALS, now: at,
    });
    expect(authorization).toContain('Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7');
  });
});

describe('bucket', () => {
  test('writes, reads, lists and deletes', async () => {
    const storage = new FakeBucket();
    const bucket = bucketOn(storage);
    await bucket.put('a/one & <two>.json', 'hello');
    expect(String(await bucket.get('a/one & <two>.json'))).toBe('hello');
    expect((await bucket.list('a/')).objects).toEqual([{ key: 'a/one & <two>.json', size: 5 }]);
    await bucket.delete('a/one & <two>.json');
    expect((await bucket.list('a/')).objects).toEqual([]);
    await expect(bucket.get('a/one & <two>.json')).rejects.toThrow('NoSuchKey');
  });

  test('lists over several pages, after a key, and by folder', async () => {
    const storage = new FakeBucket();
    storage.pageSize = 2;
    for (const n of [1, 2, 3, 4, 5]) storage.objects.set(`x/${n}/file`, Buffer.from('1'));
    const bucket = bucketOn(storage);
    expect((await bucket.list('x/')).objects).toHaveLength(5);
    expect((await bucket.list('x/', { after: 'x/3/file' })).objects.map((o) => o.key)).toEqual(['x/4/file', 'x/5/file']);
    expect((await bucket.list('x/', { delimiter: '/' })).folders).toEqual(['x/1/', 'x/2/', 'x/3/', 'x/4/', 'x/5/']);
  });

  test('an error says what the storage said, and never the key', async () => {
    const storage = new FakeBucket();
    storage.refuse = (method) => (method === 'PUT' ? 'AccessDenied' : undefined);
    const error = await bucketOn(storage).put('k', 'v').catch((e: Error) => e);
    expect(String(error)).toContain('AccessDenied');
    expect(String(error)).not.toContain(CREDENTIALS.secretAccessKey);
  });

  test('a storage that does not answer is a lost connection', async () => {
    const storage = new FakeBucket();
    storage.down = true;
    await expect(bucketOn(storage).get('k')).rejects.toMatchObject({ name: 'ConnectionLostError' });
  });

  test('an answer that is not from a storage is an error, not an empty list', async () => {
    const bucket = new S3Bucket({ endpoint: 'https://s3.test', region: 'auto', bucket: 'b1', ...CREDENTIALS },
      (async () => new Response('<html>Welcome</html>')) as typeof fetch);
    await expect(bucket.list('')).rejects.toThrow('not an S3 storage');
  });
});

describe('test of a new storage', () => {
  test('leaves nothing behind', async () => {
    const storage = new FakeBucket();
    await testAccess(bucketOn(storage), 'shop');
    expect(storage.objects.size).toBe(0);
    expect(storage.requests.map((r) => r.split(' ')[0])).toEqual(['PUT', 'GET', 'GET', 'DELETE', 'GET']);
  });
  test.each([['PUT', 'cannot write'], ['DELETE', 'cannot delete']])('names the missing permission: %s', async (method, text) => {
    const storage = new FakeBucket();
    storage.refuse = (m) => (m === method ? 'AccessDenied' : undefined);
    await expect(testAccess(bucketOn(storage), 'shop')).rejects.toThrow(text);
  });
});

test.each([
  ['https://abc.r2.cloudflarestorage.com', true], ['https://s3.eu-central-1.amazonaws.com', true], ['https://10.0.0.9:9000', true],
  ['http://abc.r2.cloudflarestorage.com', false], ['https://localhost:9000', false], ['https://127.0.0.1', false],
  ['https://169.254.169.254', false], ['https://0.0.0.0', false], ['https://[::1]', false], ['https://u:p@s3.test', false],
  ['https://s3.test/path', false], ['https://s3.test/?x=1', false], ['nonsense', false], ['https://2130706433', false],
  ['https://x.localhost', false],
])('endpoint %s: %s', (endpoint, ok) => {
  if (ok) expect(checkEndpoint(endpoint)).toBe(endpoint);
  else expect(() => checkEndpoint(endpoint)).toThrow();
});

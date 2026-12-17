import { expect, test } from 'vitest';
import type { RemoteSession } from '../ports.ts';
import { collectFacts, evaluatePreflight, type HostFacts } from '../preflight.ts';

const good: HostFacts = {
  osId: 'ubuntu', osVersion: '24.04', arch: 'x86_64', kernel: '6.8.0-50-generic',
  installedKernels: ['6.8.0-49-generic', '6.8.0-50-generic'], hasAvx: true,
  memoryMb: 4096, diskFreeGb: 40, filesystem: 'xfs',
  clockSynced: true, mongoInstalled: false, sudoWorks: true,
};

test('a good server has no findings', () => expect(evaluatePreflight(good)).toEqual([]));

test.each([
  [{ osVersion: '26.04' }, 'os', 'block'],
  [{ osId: 'debian' }, 'os', 'block'],
  [{ arch: 'aarch64' }, 'arch', 'warn'],
  [{ arch: 'riscv64' }, 'arch', 'block'],
  [{ hasAvx: false }, 'avx', 'block'],
  [{ kernel: '6.19.0-1-generic' }, 'kernel', 'block'],
  [{ kernel: '7.0.0-14-generic' }, 'kernel', 'block'],
  [{ kernel: '7.0.0-1021-aws' }, 'kernel', 'block'],
  [{ kernel: '7.0.13' }, 'kernel', 'block'],
  [{ kernel: 'strange' }, 'kernel', 'block'],
  [{ installedKernels: ['6.8.0-50-generic', '7.0.0-14-generic'] }, 'next-kernel', 'block'],
  [{ memoryMb: 1899 }, 'memory', 'block'],
  [{ memoryMb: 1900 }, 'memory', 'warn'],
  [{ memoryMb: 3799 }, 'memory', 'warn'],
  [{ memoryMb: Number.NaN }, 'memory', 'block'],
  [{ diskFreeGb: 9 }, 'disk', 'block'],
  [{ diskFreeGb: Number.NaN }, 'disk', 'block'],
  [{ filesystem: 'ext4' }, 'filesystem', 'warn'],
  [{ filesystem: 'btrfs' }, 'filesystem', 'block'],
  [{ clockSynced: false }, 'clock', 'block'],
  [{ mongoInstalled: true }, 'mongodb', 'block'],
  [{ sudoWorks: false }, 'sudo', 'block'],
] as const)('%o gives %s %s', (change, code, level) => {
  expect(evaluatePreflight({ ...good, ...change })).toEqual([
    expect.objectContaining({ code, level })]);
});
test.each(['6.18.9', '7.0.14', '7.1.0', '6.8.0-50-generic', '6.8.0-1073-aws'])('kernel %s is allowed', (kernel) =>
  expect(evaluatePreflight({ ...good, kernel })).toEqual([]));
test('aarch64 does not need AVX', () =>
  expect(evaluatePreflight({ ...good, arch: 'aarch64', hasAvx: false }).map((f) => f.code)).toEqual(['arch']));
test('the limits themselves are accepted', () =>
  expect(evaluatePreflight({ ...good, memoryMb: 3800, diskFreeGb: 10 })).toEqual([]));
test('an AWS kernel gets the AWS fix', () => {
  expect(evaluatePreflight({ ...good, kernel: '7.0.0-1021-aws' })[0]?.message).toContain('linux-aws-lts-24.04');
  expect(evaluatePreflight({ ...good, kernel: '7.0.0-14-generic' })[0]?.message).not.toContain('aws');
});

type Answer = { code?: number; stdout?: string; stderr?: string };
const ubuntu: Record<string, Answer> = {
  'cat /etc/os-release': {
    stdout: 'PRETTY_NAME="Ubuntu 24.04.3 LTS"\nNAME="Ubuntu"\nVERSION_ID="24.04"\nVERSION_CODENAME=noble\nID=ubuntu\nID_LIKE=debian\n',
  },
  'uname -m': { stdout: 'x86_64\n' },
  'uname -r': { stdout: '6.8.0-50-generic\n' },
  'ls -1 /boot': {
    stdout: 'config-6.8.0-50-generic\ngrub\nvmlinuz\nvmlinuz-6.8.0-49-generic\nvmlinuz-6.8.0-50-generic\nvmlinuz.old\n',
  },
  'grep -c -w avx /proc/cpuinfo': { stdout: '2\n' },
  'cat /proc/meminfo': { stdout: 'MemTotal:        4194304 kB\nMemFree:          100000 kB\n' },
  'df -PT -BM /var/lib/mongodb 2>/dev/null || df -PT -BM /var/lib': {
    stdout: 'Filesystem     Type 1048576-blocks  Used Available Capacity Mounted on\n/dev/vdb1      xfs           51200M 10240M   40960M      20% /var/lib/mongodb\n',
  },
  'timedatectl show -p NTPSynchronized --value': { stdout: 'yes\n' },
  'command -v mongod': { code: 1 },
  'sudo -n true': {},
};
function session(changes: Record<string, Answer> = {}): RemoteSession {
  const answers = { ...ubuntu, ...changes };
  return {
    async exec(command) {
      const answer = answers[command];
      if (!answer) throw new Error(`unexpected command: ${command}`);
      return { code: 0, stdout: '', stderr: '', ...answer };
    },
    close() {},
    forward: async () => { throw new Error('not expected'); },
  };
}

test('reads a real Ubuntu 24.04 server', async () =>
  expect(await collectFacts(session())).toEqual(good));

test.each([
  ['grep -c -w avx /proc/cpuinfo', { code: 1, stdout: '0\n' }, { hasAvx: false }],
  ['timedatectl show -p NTPSynchronized --value', { stdout: 'no\n' }, { clockSynced: false }],
  ['command -v mongod', { stdout: '/usr/bin/mongod\n' }, { mongoInstalled: true }],
  ['command -v mongod', { code: 127 }, { mongoInstalled: false }],
  ['sudo -n true', { code: 1, stderr: 'sudo: a password is required\n' }, { sudoWorks: false }],
] as const)('%s answering %o gives %o', async (command, answer, expected) =>
  expect(await collectFacts(session({ [command]: answer }))).toEqual({ ...good, ...expected }));

const REQUIRED = [
  ['cat /etc/os-release', 'operating system'],
  ['uname -m', 'architecture'],
  ['uname -r', 'kernel'],
  ['ls -1 /boot', 'installed kernels'],
  ['grep -c -w avx /proc/cpuinfo', 'AVX'],
  ['cat /proc/meminfo', 'memory'],
  ['df -PT -BM /var/lib/mongodb 2>/dev/null || df -PT -BM /var/lib', 'disk'],
  ['timedatectl show -p NTPSynchronized --value', 'clock'],
] as const;
test.each(REQUIRED)('empty output fails clearly: %s', async (command, fact) =>
  expect(collectFacts(session({ [command]: { stdout: '' } }))).rejects.toThrow(
    new RegExp(`could not read.*${fact}`, 'i')));
test.each(REQUIRED)('strange output fails clearly: %s', async (command, fact) =>
  expect(collectFacts(session({ [command]: { stdout: 'Welcome to\nmy server\n' } }))).rejects.toThrow(
    new RegExp(`could not read.*${fact}`, 'i')));
test('free space is rounded down', async () => {
  const stdout = 'h\n/dev/vda1 xfs 51200M 10M 10239M 20% /\n';
  const command = 'df -PT -BM /var/lib/mongodb 2>/dev/null || df -PT -BM /var/lib';
  expect((await collectFacts(session({ [command]: { stdout } }))).diskFreeGb).toBe(9);
});
test('a failed command is not trusted, whatever it printed', async () =>
  expect(collectFacts(session({ 'uname -m': { code: 2, stdout: 'x86_64\n' } }))).rejects.toThrow(
    /could not read.*architecture/i));
test.each([
  ['uname -r', '6.8.0\u001b[2J\n'],
  ['uname -m', 'x86_64\u001b[2J\n'],
  ['df -PT -BM /var/lib/mongodb 2>/dev/null || df -PT -BM /var/lib', '/dev/vdb1 xfs\u001b[2J 50M 10M 40M 20% /var/lib\n'],
])('terminal control characters are refused: %s', async (command, stdout) =>
  expect(collectFacts(session({ [command]: { stdout } }))).rejects.toThrow(/could not read/i));
test('a running bad kernel is reported once', () => {
  const kernel = '7.0.0-1021-aws';
  expect(evaluatePreflight({ ...good, kernel, installedKernels: [kernel] }).map((f) => f.code)).toEqual(['kernel']);
});

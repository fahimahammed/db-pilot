import type { RemoteSession } from './ports.ts';

export interface HostFacts {
  osId: string;
  osVersion: string;
  arch: string;
  kernel: string;
  /** Any of these can start after the next reboot. */
  installedKernels: readonly string[];
  hasAvx: boolean;
  memoryMb: number;
  diskFreeGb: number;
  filesystem: string;
  clockSynced: boolean;
  mongoInstalled: boolean;
  sudoWorks: boolean;
}

export interface Finding {
  code: string;
  level: 'block' | 'warn';
  message: string;
}

const COMMAND_TIMEOUT_MS = 10_000;

/** Only reads. Every command is a constant and takes no user input. */
export async function collectFacts(session: RemoteSession): Promise<HostFacts> {
  const run = (command: string) => session.exec(command, { timeoutMs: COMMAND_TIMEOUT_MS });

  /** Output that does not have the expected form is an error, never a guess. */
  const read = async (
    fact: string,
    command: string,
    pattern: RegExp,
    okCodes: readonly number[] = [0],
  ): Promise<string[]> => {
    const { code, stdout } = await run(command);
    const match = okCodes.includes(code) ? pattern.exec(stdout.trim()) : null;
    if (!match) throw new Error(`Could not read the ${fact} (command: ${command}, exit code ${code})`);
    return match.slice(1).map((value) => value ?? '');
  };
  const succeeds = async (command: string): Promise<boolean> => (await run(command)).code === 0;

  const osRelease = 'cat /etc/os-release';
  const [osId = ''] = await read('operating system', osRelease, /^ID="?([\w.-]+)"?$/m);
  const [osVersion = ''] = await read('operating system version', osRelease, /^VERSION_ID="?([\w.-]+)"?$/m);
  const [arch = ''] = await read('architecture', 'uname -m', /^([\w-]+)$/);
  const [kernel = ''] = await read('kernel', 'uname -r', /^([\w.+~-]+)$/);
  const boot = await run('ls -1 /boot');
  const installedKernels = [...boot.stdout.matchAll(/^vmlinuz-([\w.+~-]+)$/gm)].map((m) => m[1] ?? '');
  if (boot.code !== 0 || installedKernels.length === 0) {
    throw new Error(`Could not read the installed kernels (command: ls -1 /boot, exit code ${boot.code})`);
  }
  // grep exits with 1 when it counts zero lines.
  const [avxCount] = await read('AVX support', 'grep -c -w avx /proc/cpuinfo', /^(\d+)$/, [0, 1]);
  const [memoryKb] = await read('memory', 'cat /proc/meminfo', /^MemTotal:\s+(\d+) kB$/m);
  const [filesystem = '', diskFree] = await read(
    'disk',
    // A data volume is mounted on /var/lib/mongodb, if there is one.
    'df -PT -BM /var/lib/mongodb 2>/dev/null || df -PT -BM /var/lib',
    /^\S+\s+([\w.-]+)\s+\d+M\s+\d+M\s+(\d+)M\s+\d+%\s+\/.*$/m,
  );
  const [synced] = await read(
    'clock status',
    'timedatectl show -p NTPSynchronized --value',
    /^(yes|no)$/,
  );

  return {
    osId,
    osVersion,
    arch,
    kernel,
    installedKernels,
    hasAvx: Number(avxCount) > 0,
    memoryMb: Math.floor(Number(memoryKb) / 1024),
    diskFreeGb: Math.floor(Number(diskFree) / 1024),
    filesystem,
    clockSynced: synced === 'yes',
    mongoInstalled: await succeeds('command -v mongod'),
    sudoWorks: await succeeds('sudo -n true'),
  };
}

/** An empty list means the server is ready. */
export function evaluatePreflight(facts: HostFacts): Finding[] {
  const findings: Finding[] = [];
  const block = (code: string, message: string) => findings.push({ code, level: 'block', message });
  const warn = (code: string, message: string) => findings.push({ code, level: 'warn', message });

  if (facts.osId !== 'ubuntu' || facts.osVersion !== '24.04') {
    block('os', `This server runs ${facts.osId} ${facts.osVersion}. Reinstall it with Ubuntu 24.04 LTS.`);
  }

  if (facts.arch === 'aarch64') {
    warn('arch', 'ARM servers are not tested yet. Use an x86_64 (amd64) server for production.');
  } else if (facts.arch !== 'x86_64') {
    block('arch', `The ${facts.arch} processor is not supported. Use an x86_64 (amd64) server.`);
  } else if (!facts.hasAvx) {
    block('avx', 'The processor has no AVX, which MongoDB needs. Choose another server type, or ask the provider to expose the host CPU.');
  }

  const kernelProblem = checkKernel(facts.kernel);
  if (kernelProblem) block('kernel', kernelProblem);
  const unsafe = facts.installedKernels.filter((k) => k !== facts.kernel && checkKernel(k));
  if (unsafe.length > 0) {
    block(
      'next-kernel',
      `Kernel ${unsafe.join(', ')} is installed and may start after a reboot, but MongoDB can crash on it. Remove it and keep kernel 6.8. Step 3 of docs/08-aws-ec2-testing.md shows how.`,
    );
  }

  // Written as "not at least", so a value that is not a number also blocks.
  if (!(facts.memoryMb >= 1900)) {
    block('memory', `The server has ${facts.memoryMb} MB of memory. Use at least 2 GB.`);
  } else if (facts.memoryMb < 3800) {
    warn('memory', `The server has ${facts.memoryMb} MB of memory. Use at least 4 GB for production.`);
  }

  if (!(facts.diskFreeGb >= 10)) {
    block('disk', `The data disk has ${facts.diskFreeGb} GB free. Free up space or add a disk to reach at least 10 GB.`);
  }

  if (facts.filesystem === 'ext4') {
    warn('filesystem', 'The data disk uses ext4. Use an XFS volume mounted on /var/lib/mongodb for production.');
  } else if (facts.filesystem !== 'xfs') {
    block('filesystem', `The data disk uses ${facts.filesystem}, which is not supported. Use an XFS volume.`);
  }

  if (!facts.clockSynced) {
    block('clock', 'The clock is not synchronized. Run: sudo timedatectl set-ntp true');
  }
  if (facts.mongoInstalled) {
    block('mongodb', 'MongoDB is already installed. Use a new server, so existing data stays safe.');
  }
  if (!facts.sudoWorks) {
    block('sudo', 'The login user cannot use sudo without a password. Follow section B of docs/04-setup-guide.md.');
  }
  return findings;
}

/** MongoDB can crash on kernels 6.19 to 7.0.13. */
function checkKernel(kernel: string): string | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(kernel);
  if (!match) return `Kernel version "${kernel}" is not recognized. Use the Ubuntu 24.04 kernel 6.8.`;
  const [major = 0, minor = 0, patch = 0] = match.slice(1).map(Number);
  const affected = (major === 6 && minor >= 19) || (major === 7 && minor === 0 && patch <= 13);
  if (!affected) return undefined;
  const fix = kernel.endsWith('-aws')
    ? 'Install linux-aws-lts-24.04 and start kernel 6.8. See step 3 of docs/08-aws-ec2-testing.md.'
    : 'Install linux-generic and start kernel 6.8.';
  return `MongoDB can crash on kernel ${kernel}. ${fix}`;
}

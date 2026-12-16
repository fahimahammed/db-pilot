import type { Mongo } from './mongo.ts';
import type { SetConfig, SetStatus } from './members.ts';
import type { DatabaseNode } from './node.ts';
import { readConfig, readStatus } from './tools.ts';

/** `null` means that the value is not known. It is never shown as zero. */
export interface Metrics {
  at: number;
  role: 'primary' | 'secondary' | 'other' | null;
  uptimeSeconds: number | null;
  cpuPercent: number | null;
  memoryUsedPercent: number | null;
  diskUsedPercent: number | null;
  diskFreeBytes: number | null;
  diskReadBytesPerSecond: number | null;
  diskWriteBytesPerSecond: number | null;
  networkInBytesPerSecond: number | null;
  networkOutBytesPerSecond: number | null;
  connections: number | null;
  connectionLimit: number | null;
  operationsPerSecond: number | null;
  cacheUsedPercent: number | null;
  /** Behind the primary. Null for the primary itself, and when nobody knows. */
  replicationLagSeconds: number | null;
  oplogWindowSeconds: number | null;
}

/** Counters that only grow. Two samples give a speed. */
interface Counters {
  cpuBusy: number | null;
  cpuTotal: number | null;
  netIn: number | null;
  netOut: number | null;
  diskRead: number | null;
  diskWrite: number | null;
  operations: number | null;
}
export interface Sample {
  metrics: Metrics;
  counters: Counters;
  /** The replica set, as this server sees it. */
  set: { config: SetConfig; status: SetStatus };
}

const SECTOR_BYTES = 512;
const num = (value: unknown): number | null => {
  const n = typeof value === 'number' ? value : typeof value === 'bigint' ? Number(value)
    : value !== null && typeof value === 'object' ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
};
const percent = (part: number | null, whole: number | null): number | null =>
  part === null || whole === null || whole <= 0 ? null : Math.min(100, Math.max(0, (part / whole) * 100));

/** Reads from files in /proc, with fixed commands and without root. */
export function parseHost(text: string): Pick<Metrics, 'memoryUsedPercent' | 'diskUsedPercent' | 'diskFreeBytes'> & Omit<Counters, 'operations'> {
  const cpu = /^cpu +([\d ]+)$/m.exec(text)?.[1]?.trim().split(/ +/).map(Number);
  // user, nice, system, idle, iowait, irq, softirq, steal. Guest time is already part of user time.
  const cpuTotal = cpu && cpu.length >= 8 ? cpu.slice(0, 8).reduce((a, b) => a + b, 0) : null;
  const memory = (key: string) => num(Number(new RegExp(`^${key}: +(\\d+) kB$`, 'm').exec(text)?.[1] ?? NaN));
  const total = memory('MemTotal');
  const available = memory('MemAvailable');
  const disk = /^(\/\S+) +(\d+) +(\d+) +(\d+) +\d+% +\/.*$/m.exec(text);
  const [used, free] = [num(Number(disk?.[3] ?? NaN)), num(Number(disk?.[4] ?? NaN))];
  const device = disk?.[1]?.replace(/^\/dev\//, '');
  const io = device && text.split('\n').map((l) => l.trim().split(/ +/)).find((f) => f.length >= 14 && f[2] === device);
  let [netIn, netOut]: (number | null)[] = [null, null];
  for (const [, name, values = ''] of text.matchAll(/^ *([\w.@-]+): *((?:\d+ +){15}\d+)$/gm)) {
    if (name === 'lo') continue;
    const fields = values.trim().split(/ +/).map(Number);
    netIn = (netIn ?? 0) + (fields[0] ?? 0);
    netOut = (netOut ?? 0) + (fields[8] ?? 0);
  }
  return {
    cpuTotal,
    cpuBusy: cpuTotal === null || !cpu ? null : cpuTotal - (cpu[3] ?? 0) - (cpu[4] ?? 0),
    memoryUsedPercent: percent(total !== null && available !== null ? total - available : null, total),
    diskUsedPercent: percent(used, used !== null && free !== null ? used + free : null),
    diskFreeBytes: free,
    diskRead: io ? num(Number(io[5]) * SECTOR_BYTES) : null,
    diskWrite: io ? num(Number(io[9]) * SECTOR_BYTES) : null,
    netIn: netIn ?? null,
    netOut: netOut ?? null,
  };
}

const HOST_COMMAND = 'cat /proc/stat /proc/meminfo /proc/net/dev /proc/diskstats; df -P -B1 /var/lib/mongodb';

async function readMongo(m: Mongo) {
  const status = await m.command('admin', { serverStatus: 1, metrics: 0, locks: 0, tcmalloc: 0 });
  const hello = await m.command('admin', { hello: 1 });
  const oplogTime = async (direction: 1 | -1): Promise<number | null> => {
    const answer = await m.command('local', {
      find: 'oplog.rs', sort: { $natural: direction }, limit: 1, projection: { wall: 1 },
    });
    const wall = (answer['cursor'] as { firstBatch: { wall?: unknown }[] } | undefined)?.firstBatch[0]?.wall;
    return wall instanceof Date ? wall.getTime() : null;
  };
  const [first, last] = [await oplogTime(1), await oplogTime(-1)];
  const set = { config: await readConfig(m), status: await readStatus(m) };
  const counters = status['opcounters'] as Record<string, unknown> | undefined;
  const counted = ['insert', 'query', 'update', 'delete', 'getmore', 'command'].map((key) => num(counters?.[key]));
  const connections = status['connections'] as Record<string, unknown> | undefined;
  const [current, available] = [num(connections?.['current']), num(connections?.['available'])];
  const cache = (status['wiredTiger'] as { cache?: Record<string, unknown> } | undefined)?.cache;
  return {
    set,
    role: hello['isWritablePrimary'] === true ? 'primary' as const : hello['secondary'] === true ? 'secondary' as const : 'other' as const,
    uptimeSeconds: num(status['uptime']),
    connections: current,
    connectionLimit: current === null || available === null ? null : current + available,
    cacheUsedPercent: percent(num(cache?.['bytes currently in the cache']), num(cache?.['maximum bytes configured'])),
    oplogWindowSeconds: first === null || last === null ? null : (last - first) / 1000,
    operations: counted.some((n) => n === null) ? null : counted.reduce<number>((a, n) => a + (n ?? 0), 0),
  };
}

export async function takeSample(
  node: DatabaseNode,
  ca: string,
  login: { username: string; password: string },
  previous: Sample | undefined,
  now: () => number,
): Promise<Sample> {
  const host = parseHost((await node.exec(HOST_COMMAND)).stdout);
  const mongo = await node.mongo(ca, login, readMongo);
  const at = now();
  const counters: Counters = {
    cpuBusy: host.cpuBusy, cpuTotal: host.cpuTotal, netIn: host.netIn, netOut: host.netOut,
    diskRead: host.diskRead, diskWrite: host.diskWrite, operations: mongo.operations,
  };
  /** A counter that went down was reset by a restart, so there is no speed this time. */
  const grown = (key: keyof Counters): number | null => {
    const [old, current] = [previous?.counters[key] ?? null, counters[key]];
    return old === null || current === null || current < old ? null : current - old;
  };
  const seconds = previous ? (at - previous.metrics.at) / 1000 : 0;
  const speed = (key: keyof Counters): number | null => {
    const difference = grown(key);
    return difference === null || seconds <= 0 ? null : difference / seconds;
  };
  return {
    counters,
    set: mongo.set,
    metrics: {
      at,
      role: mongo.role,
      uptimeSeconds: mongo.uptimeSeconds,
      cpuPercent: percent(grown('cpuBusy'), grown('cpuTotal')),
      memoryUsedPercent: host.memoryUsedPercent,
      diskUsedPercent: host.diskUsedPercent,
      diskFreeBytes: host.diskFreeBytes,
      diskReadBytesPerSecond: speed('diskRead'),
      diskWriteBytesPerSecond: speed('diskWrite'),
      networkInBytesPerSecond: speed('netIn'),
      networkOutBytesPerSecond: speed('netOut'),
      connections: mongo.connections,
      connectionLimit: mongo.connectionLimit,
      operationsPerSecond: speed('operations'),
      cacheUsedPercent: mongo.cacheUsedPercent,
      replicationLagSeconds: null,
      oplogWindowSeconds: mongo.oplogWindowSeconds,
    },
  };
}

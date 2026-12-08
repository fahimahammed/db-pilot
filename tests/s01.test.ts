import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run } from '../src/cli/run.js';
import { EXIT } from '../src/core/errors.js';

function makeHome(): string {
  return mkdtempSync(join(tmpdir(), 'dbpilot-s01-'));
}

class Capture extends Writable {
  chunks: string[] = [];
  _write(chunk: unknown, _enc: string, cb: () => void): void {
    this.chunks.push(String(chunk));
    cb();
  }
  get text(): string {
    return this.chunks.join('');
  }
}

async function invoke(args: string[], home: string | undefined): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout = new Capture();
  const stderr = new Capture();
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (home === undefined) {
    delete env['DBPILOT_HOME'];
  } else {
    env['DBPILOT_HOME'] = home;
  }
  const code = await run({ argv: args, env, stdout, stderr });
  return { code, stdout: stdout.text, stderr: stderr.text };
}

function parseJsonEnvelope(stdout: string): Record<string, unknown> {
  const lines = stdout.split('\n').filter((l) => l.length > 0);
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0] as string) as Record<string, unknown>;
}

let homes: string[] = [];

beforeEach(() => {
  homes = [];
});

afterEach(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

function track(home: string): string {
  homes.push(home);
  return home;
}

describe('S01 init', () => {
  it('creates state with 0700/0600 modes and a v1 JSON envelope', async () => {
    const home = track(makeHome());
    rmSync(home, { recursive: true, force: true });

    const result = await invoke(['init', '--output', 'json'], home);
    expect(result.code).toBe(EXIT.SUCCESS);
    const envelope = parseJsonEnvelope(result.stdout);
    expect(envelope).toMatchObject({ schemaVersion: 1, ok: true, command: 'init', operationId: null });
    expect(result.stderr).toBe('');

    expect(statSync(home).mode & 0o777).toBe(0o700);
    expect(statSync(join(home, 'config.yaml')).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, 'servers.yaml')).mode & 0o777).toBe(0o600);
  });

  it('reruns preserve bytes and report unchanged', async () => {
    const home = track(makeHome());
    await invoke(['init'], home);
    const configBefore = readFileSync(join(home, 'config.yaml'), 'utf8');
    const serversBefore = readFileSync(join(home, 'servers.yaml'), 'utf8');

    const result = await invoke(['init', '--output', 'json'], home);
    expect(result.code).toBe(EXIT.SUCCESS);
    expect(readFileSync(join(home, 'config.yaml'), 'utf8')).toBe(configBefore);
    expect(readFileSync(join(home, 'servers.yaml'), 'utf8')).toBe(serversBefore);
    const data = parseJsonEnvelope(result.stdout)['data'] as { config: string; servers: string };
    expect(data.config).toBe('unchanged');
    expect(data.servers).toBe('unchanged');
  });

  it('runs init concurrently without partially published YAML', async () => {
    const home = track(makeHome());
    rmSync(home, { recursive: true, force: true });
    const results = await Promise.all([
      invoke(['init', '--output', 'json'], home),
      invoke(['init', '--output', 'json'], home),
      invoke(['init', '--output', 'json'], home),
    ]);
    for (const r of results) expect(r.code).toBe(EXIT.SUCCESS);
    // State validates afterwards: run doctor.
    const doctor = await invoke(['doctor', '--output', 'json'], home);
    expect(doctor.code).toBe(EXIT.SUCCESS);
    expect(parseJsonEnvelope(doctor.stdout)['ok']).toBe(true);
  });

  it('refuses a relative DBPILOT_HOME with exit 2', async () => {
    const result = await invoke(['init', '--output', 'json'], 'relative/state');
    expect(result.code).toBe(EXIT.USAGE);
    expect(parseJsonEnvelope(result.stdout)['ok']).toBe(false);
  });

  it('refuses unsafe file permissions without changing bytes', async () => {
    const home = track(makeHome());
    await invoke(['init'], home);
    const configPath = join(home, 'config.yaml');
    writeFileSync(configPath, readFileSync(configPath, 'utf8'));
    const { chmodSync } = await import('node:fs');
    chmodSync(configPath, 0o644);
    const before = readFileSync(configPath, 'utf8');

    const result = await invoke(['init', '--output', 'json'], home);
    expect(result.code).toBe(EXIT.STATE_CONFLICT);
    expect(readFileSync(configPath, 'utf8')).toBe(before);
    const envelope = parseJsonEnvelope(result.stdout);
    expect(envelope['ok']).toBe(false);
    expect((envelope['error'] as { code: string }).code).toBe('UNSAFE_STATE');
  });

  it('refuses malformed and newer-schema YAML', async () => {
    const badYaml = track(makeHome());
    await invoke(['init'], badYaml);
    writeFileSync(join(badYaml, 'config.yaml'), 'not: [valid');
    const malformed = await invoke(['init', '--output', 'json'], badYaml);
    expect(malformed.code).toBe(EXIT.STATE_CONFLICT);

    const newer = track(makeHome());
    await invoke(['init'], newer);
    writeFileSync(join(newer, 'config.yaml'), 'schemaVersion: 2\noutput: text\n');
    const newerResult = await invoke(['init', '--output', 'json'], newer);
    expect(newerResult.code).toBe(EXIT.STATE_CONFLICT);
  });

  it('never writes into symlink targets', async () => {
    const dir = track(makeHome());
    const outside = join(dir, 'outside');
    mkdirSync(outside, { recursive: true });
    const target = join(outside, 'config.yaml');
    writeFileSync(target, 'real: data\n');

    const home = track(makeHome());
    rmSync(home, { recursive: true, force: true });
    mkdirSync(home, { recursive: true });
    symlinkSync(target, join(home, 'config.yaml'));

    const result = await invoke(['init', '--output', 'json'], home);
    expect(result.code).toBe(EXIT.STATE_CONFLICT);
    expect(readFileSync(target, 'utf8')).toBe('real: data\n');
  });
});

describe('S01 doctor', () => {
  it('reports failed check (exit 8) before init without creating state', async () => {
    const home = track(makeHome());
    rmSync(home, { recursive: true, force: true });
    const base = join(home, 'fresh');
    mkdirSync(base, { recursive: true });

    const result = await invoke(['doctor', '--output', 'json'], join(base, 'state'));
    expect(result.code).toBe(EXIT.CRITICAL);
    const envelope = parseJsonEnvelope(result.stdout);
    expect(envelope).toMatchObject({ schemaVersion: 1, ok: false, command: 'doctor' });
    expect((envelope['error'] as { code: string }).code).toBe('STATE_MISSING');
    // Nothing was created: the parent dir should still be empty.
    const { readdirSync } = await import('node:fs');
    expect(readdirSync(base)).toEqual([]);
  });

  it('reports healthy after init (exit 0)', async () => {
    const home = track(makeHome());
    await invoke(['init'], home);
    const result = await invoke(['doctor', '--output', 'json'], home);
    expect(result.code).toBe(EXIT.SUCCESS);
    const data = parseJsonEnvelope(result.stdout)['data'] as { healthy: boolean };
    expect(data.healthy).toBe(true);
  });

  it('reports critical on unsafe permissions without changing state', async () => {
    const home = track(makeHome());
    await invoke(['init'], home);
    const serversPath = join(home, 'servers.yaml');
    const before = readFileSync(serversPath, 'utf8');
    const { chmodSync } = await import('node:fs');
    chmodSync(serversPath, 0o644);

    const result = await invoke(['doctor', '--output', 'json'], home);
    expect(result.code).toBe(EXIT.CRITICAL);
    expect(readFileSync(serversPath, 'utf8')).toBe(before);
  });
});

describe('S01 help/version', () => {
  it('--help and --version work before init and perform no state I/O', async () => {
    const home = track(makeHome());
    const missing = join(home, 'never-created');

    const help = await invoke(['--help'], missing);
    expect(help.code).toBe(EXIT.SUCCESS);
    expect(help.stdout).toContain('dbpilot');

    const version = await invoke(['--version'], missing);
    expect(version.code).toBe(EXIT.SUCCESS);
    const { existsSync } = await import('node:fs');
    expect(existsSync(missing)).toBe(false);
  });

  it('text output goes to stdout, stderr stays clean', async () => {
    const home = track(makeHome());
    const init = await invoke(['init'], home);
    expect(init.code).toBe(EXIT.SUCCESS);
    expect(init.stdout).toContain('local state');
    expect(init.stderr).toBe('');

    const doctor = await invoke(['doctor'], home);
    expect(doctor.code).toBe(EXIT.SUCCESS);
    expect(doctor.stdout).toContain('healthy');
    expect(doctor.stderr).toBe('');
  });
});

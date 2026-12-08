import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { DbpilotError, EXIT, unexpectedError, unsafeState, type CliPhase } from '../core/errors.js';
import {
  ConfigSchema,
  FILE_MODE,
  HOME_MODE,
  MAX_YAML_BYTES,
  ServersSchema,
  type Config,
} from '../core/schemas.js';

export const CONFIG_NAME = 'config.yaml';
export const SERVERS_NAME = 'servers.yaml';

export interface Snapshot {
  config: Config;
  /** Raw bytes, preserved so `init` can avoid rewriting unchanged files. */
  configText: string;
  serversText: string;
}

/**
 * Filesystem adapter for local state. `core` drives policy through this port;
 * only this adapter touches the real filesystem.
 */
export class FsState {
  private constructor(private readonly root: string) {}

  /** Open state at `rawHome`: canonicalize, then refuse symlinked homes. */
  static open(rawHome: string, phase: CliPhase): FsState {
    return new FsState(canonicalize(rawHome, phase));
  }

  get home(): string {
    return this.root;
  }

  get paths(): { home: string; config: string; servers: string } {
    return {
      home: this.root,
      config: path.join(this.root, CONFIG_NAME),
      servers: path.join(this.root, SERVERS_NAME),
    };
  }

  /**
   * Refuse symlinked components at or below the canonical home. Parents above
   * the home are already resolved by `open()`; this guards TOCTOU swaps.
   * Read-only: safe for doctor.
   */
  assertTrusted(phase: CliPhase): void {
    let current = this.root;
    while (true) {
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(current);
      } catch (error: unknown) {
        if (isEnoent(error)) {
          const parent = path.dirname(current);
          if (parent === current) return;
          current = parent;
          continue;
        }
        throw unexpectedError(phase, `Cannot inspect state path ${current}.`);
      }
      if (stat.isSymbolicLink()) {
        throw unsafeState(
          phase,
          `Refusing symlinked state path: ${current}.`,
          'Point DBPILOT_HOME at a real directory.',
        );
      }
      const parent = path.dirname(current);
      if (parent === current) return;
      current = parent;
    }
  }

  /** The runtime account must own the state home. Read-only: safe for doctor. */
  assertOwnership(phase: CliPhase): void {
    const euid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    if (euid === undefined) return; // Non-POSIX: no ownership model to enforce.
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(this.root);
    } catch (error: unknown) {
      if (isEnoent(error)) return; // Nothing to own yet; init creates it.
      throw unexpectedError(phase, `Cannot inspect state path ${this.root}.`);
    }
    if (stat.uid !== euid) {
      throw unsafeState(phase, `State home ${this.root} is not owned by the current user.`);
    }
  }

  /**
   * Ensure the home dir exists with 0700. Fresh homes are created and secured;
   * pre-existing homes with wrong modes are refused, never silently repaired.
   */
  ensureHome(): void {
    const existing = lstatOrUndefined(this.root, 'init');
    if (existing !== undefined) {
      if (existing.isSymbolicLink()) {
        throw unsafeState('init', `State home is a symlink: ${this.root}.`);
      }
      if (!existing.isDirectory()) {
        throw unsafeState('init', `State home is not a directory: ${this.root}.`);
      }
      if ((existing.mode & 0o777) !== HOME_MODE) {
        throw unsafeState(
          'init',
          `State directory ${this.root} has unsafe permissions.`,
          'Fix permissions to 0700 or move the directory aside.',
        );
      }
      this.assertOwnership('init');
      return;
    }
    try {
      fs.mkdirSync(this.root, { recursive: true });
    } catch {
      throw unexpectedError('init', `Cannot create state directory ${this.root}.`);
    }
    try {
      fs.chmodSync(this.root, HOME_MODE);
    } catch {
      throw unexpectedError('init', `Cannot secure state directory ${this.root}.`);
    }
    const created = lstatOrUndefined(this.root, 'init');
    if (created === undefined || created.isSymbolicLink() || !created.isDirectory()) {
      throw unsafeState('init', `State home is not a usable directory: ${this.root}.`);
    }
    if ((created.mode & 0o777) !== HOME_MODE) {
      throw unexpectedError('init', `Cannot secure state directory ${this.root}.`);
    }
    this.assertOwnership('init');
  }

  /**
   * Validate pre-existing files before init publishes. Refuses unsafe or
   * invalid bytes; missing files are left for publishing. Never writes.
   */
  assertSafeToPublish(phase: CliPhase): void {
    const { config, servers } = this.paths;
    this.assertExistingFile(config, phase, (text) => this.parseConfigSnapshot(text, phase));
    this.assertExistingFile(servers, phase, (text) => this.parseServersSnapshot(text, phase));
  }

  private assertExistingFile(target: string, phase: CliPhase, validate: (text: string) => void): void {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(target);
    } catch (error: unknown) {
      if (isEnoent(error)) return;
      throw unexpectedError(phase, `Cannot inspect ${target}.`);
    }
    if (stat.isSymbolicLink()) {
      throw unsafeState(phase, `Refusing symlinked state file: ${target}.`, 'Restore real state files first.');
    }
    if (!stat.isFile()) {
      throw unsafeState(phase, `State path is not a regular file: ${target}.`);
    }
    if ((stat.mode & 0o777) !== FILE_MODE) {
      throw unsafeState(
        phase,
        `State file ${target} has unsafe permissions.`,
        'Fix permissions to 0600 or move the directory aside.',
      );
    }
    let text: string;
    try {
      text = fs.readFileSync(target, 'utf8');
    } catch {
      throw unexpectedError(phase, `Cannot read ${target}.`);
    }
    validate(text);
  }

  /**
   * Publish `target` only when missing. Uses an exclusive same-directory temp
   * file (mode 0600), fsync, atomic rename, parent sync. Existing files are
   * never touched, so reruns preserve contents byte-for-byte and an
   * interrupted write leaves either the complete file or nothing behind.
   */
  publishIfMissing(target: string, text: string): 'created' | 'unchanged' {
    try {
      fs.lstatSync(target);
      return 'unchanged';
    } catch (error: unknown) {
      if (!isEnoent(error)) {
        throw unexpectedError('init', `Cannot inspect ${target}.`);
      }
    }

    const tmp = path.join(path.dirname(target), `.tmp-${randomUUID()}`);
    let fd: number | undefined;
    try {
      fd = fs.openSync(tmp, 'wx', FILE_MODE);
      fs.writeFileSync(fd, text, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.chmodSync(tmp, FILE_MODE);
      fs.renameSync(tmp, target);
      const dirFd = fs.openSync(path.dirname(target), 'r');
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch (error: unknown) {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
      cleanup(tmp);
      if (isEexist(error)) {
        // A concurrent `init` published first; identical defaults converge.
        return 'unchanged';
      }
      throw unexpectedError('init', `Cannot publish ${target}.`);
    }
    return 'created';
  }

  readSnapshot(phase: CliPhase): Snapshot {
    const { config, servers } = this.paths;
    const configText = readFileSyncOrThrow(config, phase);
    const serversText = readFileSyncOrThrow(servers, phase);
    return { config: parseConfig(configText, phase), configText, serversText };
  }

  parseConfigSnapshot(text: string, phase: CliPhase): Config {
    return parseConfig(text, phase);
  }

  parseServersSnapshot(text: string, phase: CliPhase): void {
    parseYamlStrict(text, 'servers.yaml', phase);
    const parsed: unknown = parseYaml(text);
    const result = ServersSchema.safeParse(parsed);
    if (!result.success) {
      throw unsafeState(phase, 'servers.yaml failed schema validation.', 'Re-run init on a clean home.');
    }
  }
}

/**
 * Resolve `rawHome` to a canonical path: refuse a symlinked home itself,
 * then `realpath` the nearest existing ancestor (so system symlinks like
 * macOS `/tmp -> /private/tmp` resolve instead of failing trust).
 */
function canonicalize(rawHome: string, phase: CliPhase): string {
  const normalized = path.normalize(rawHome);
  if (!path.isAbsolute(normalized)) {
    throw unsafeState(phase, `State home is not absolute: ${rawHome}.`, 'Use an absolute DBPILOT_HOME.');
  }
  const homeStat = lstatOrUndefined(normalized, phase);
  if (homeStat?.isSymbolicLink() === true) {
    throw unsafeState(phase, `Refusing symlinked state home: ${normalized}.`, 'Point DBPILOT_HOME at a real directory.');
  }
  let probe = normalized;
  const tail: string[] = [];
  while (lstatOrUndefined(probe, phase) === undefined) {
    const parent = path.dirname(probe);
    if (parent === probe) {
      throw unexpectedError(phase, `Cannot resolve state path ${normalized}.`);
    }
    tail.unshift(path.basename(probe));
    probe = parent;
  }
  let real: string;
  try {
    real = fs.realpathSync(probe);
  } catch {
    throw unexpectedError(phase, `Cannot resolve state path ${normalized}.`);
  }
  return tail.length > 0 ? path.join(real, ...tail) : real;
}

function lstatOrUndefined(target: string, phase: CliPhase): fs.Stats | undefined {
  try {
    return fs.lstatSync(target);
  } catch (error: unknown) {
    if (isEnoent(error)) return undefined;
    throw unexpectedError(phase, `Cannot inspect ${target}.`);
  }
}

function parseConfig(text: string, phase: CliPhase): Config {
  parseYamlStrict(text, 'config.yaml', phase);
  const parsed: unknown = parseYaml(text);
  const result = ConfigSchema.safeParse(parsed);
  if (!result.success) {
    throw unsafeState(phase, 'config.yaml failed schema validation.', 'Re-run init on a clean home.');
  }
  return result.data;
}

/** Parse YAML with the spec's safety bounds: size cap, no aliases, no duplicate keys. */
function parseYamlStrict(text: string, name: string, phase: CliPhase): void {
  if (Buffer.byteLength(text, 'utf8') > MAX_YAML_BYTES) {
    throw unsafeState(phase, `${name} exceeds the ${MAX_YAML_BYTES}-byte limit.`);
  }
  try {
    parseYaml(text, { maxAliasCount: 0, uniqueKeys: true });
  } catch {
    throw unsafeState(phase, `${name} is not valid YAML.`, 'Re-run init on a clean home.');
  }
}

function readFileSyncOrThrow(target: string, phase: CliPhase): string {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch (error: unknown) {
    if (isEnoent(error)) {
      throw new DbpilotError({
        code: 'STATE_MISSING',
        message: `State file is missing: ${target}.`,
        exitCode: EXIT.CRITICAL,
        phase,
        hint: 'Run `dbpilot init` to create local state.',
      });
    }
    throw unexpectedError(phase, `Cannot inspect ${target}.`);
  }
  if (stat.isSymbolicLink()) {
    throw unsafeState(phase, `Refusing symlinked state file: ${target}.`, 'Restore real state files.');
  }
  if (!stat.isFile()) {
    throw unsafeState(phase, `State path is not a regular file: ${target}.`);
  }
  if ((stat.mode & 0o777) !== FILE_MODE) {
    throw unsafeState(phase, `State file ${target} has unsafe permissions.`, 'Use mode 0600.');
  }
  try {
    return fs.readFileSync(target, 'utf8');
  } catch {
    throw unexpectedError(phase, `Cannot read ${target}.`);
  }
}

function cleanup(target: string): void {
  try {
    fs.rmSync(target, { force: true });
  } catch {
    // ignore
  }
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

function isEexist(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST';
}
